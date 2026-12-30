"use client";

// Estimates & Billing workspace. One client component renders every
// /estimates section (overview / estimates / quotations /
// delivery-challans / invoices / payments-receipts); the expandable
// sidebar owns navigation, exactly like Projects & BOQ — no tab bar.
//
// API contract (src/app/api/estimates):
//   GET  ?view=list|invoices|challans|payments
//   GET  ?view=detail&id=<estimateId>
//   POST { action: "create_estimate", kind, customerId, customerName,
//          siteAddress, validUntil, notes, items[] }
//   POST { action: "update_status", id, estimateId, status }
//   POST { action: "convert_project" | "convert_job" | "convert_invoice"
//                | "create_challan", id, estimateId }
//   POST { action: "challan_to_invoice", id, challanId }
//   POST { action: "create_invoice_direct", customerId, customerName,
//          siteAddress, notes, items[] }
//   POST { action: "record_payment", invoiceId, amount, method, reference }
// Customers come from GET /api/customers (bare array: id, name, phone,
// addressText, ...). Response rows are read through alias-tolerant
// helpers below so minor field-name drift cannot blank a table.

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import SideDrawer from "@/components/ui/SideDrawer";
import SearchableSelect from "@/components/ui/SearchableSelect";
import DateField from "@/components/ui/DateField";
import { useRole } from "@/contexts/RoleContext";
import { formatCurrency, formatDate, cn } from "@/lib/utils";
import toastNotify from "@/lib/toast";
import InvoiceActionsMenu from "@/components/estimates/InvoiceActionsMenu";
import RecurringInvoicesPanel from "@/components/estimates/RecurringInvoicesPanel";
import DeliveryNoteReturnsPanel from "@/components/estimates/DeliveryNoteReturnsPanel";
import SalesDocsPanel from "@/components/estimates/SalesDocsPanel";
import BoqExcelTools, { downloadEstimateExcel, type ImportedBoq } from "@/components/estimates/BoqExcelPanel";
import {
  computeGstTotals,
  normalizeBoqTemplateSettings,
  DEFAULT_BOQ_TEMPLATE,
  type BoqTemplateSettings,
  type GstMode,
} from "@/lib/estimates/boqTemplate";
import {
  estimateSectionBySlug,
  canSeeEstimateSection,
} from "@/components/estimates/estimateSections";
import {
  PLACES_OF_SUPPLY,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_TOTAL_CHARS,
  encodeParityNotes,
  parseParityNotes,
  defaultExpiryDate,
  pktToday,
  customerOutstanding,
  assessCredit,
  isSafeAttachmentDataUrl,
  type ParityAttachment,
} from "@/components/estimates/estimateParity";
import {
  Calculator,
  FileText,
  Layers,
  Truck,
  Receipt,
  Wallet,
  Plus,
  Search,
  RefreshCw,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  AlertCircle,
  Trash2,
  Send,
  Ban,
  FolderKanban,
  Briefcase,
  PackageCheck,
  CreditCard,
  MapPin,
  ShieldAlert,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  GripVertical,
  Paperclip,
  ScanBarcode,
  UserPlus,
  Eye,
  Printer,
  Download,
  Pencil,
} from "lucide-react";

type Row = Record<string, any>;
type EstimateKind = "ESTIMATE" | "BOQ" | "QUOTATION";

const INPUT_CLS =
  "w-full h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white text-xs font-medium text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20 transition";
const LABEL_CLS = "block text-[11px] font-bold uppercase tracking-wide text-[#52525B] mb-1";
const PRIMARY_BTN =
  "h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]";
const GHOST_BTN =
  "h-9 px-3 rounded-lg border border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#52525B] inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50 disabled:pointer-events-none";
const TH_CLS =
  "px-3 py-2.5 text-left text-[10px] font-bold uppercase tracking-widest text-[#71717A] whitespace-nowrap";
const TD_CLS = "px-3 py-2.5 text-xs text-[#27272A] whitespace-nowrap";

// ---------------------------------------------------------------------------
// Alias-tolerant row readers
// ---------------------------------------------------------------------------

const pick = (row: Row | null | undefined, keys: string[]): any => {
  if (!row) return undefined;
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null && row[k] !== "") return row[k];
  }
  return undefined;
};

const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const asArray = (data: any, keys: string[]): Row[] => {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    for (const k of keys) if (Array.isArray(data[k])) return data[k];
    if (Array.isArray(data.data)) return data.data;
    if (Array.isArray(data.items)) return data.items;
  }
  return [];
};

export const normKind = (row: Row): EstimateKind => {
  const raw = String(pick(row, ["kind", "type", "documentType", "docType"]) || "ESTIMATE").toUpperCase();
  if (raw.includes("BOQ") || raw.includes("BILL")) return "BOQ";
  if (raw.includes("QUOT")) return "QUOTATION";
  return "ESTIMATE";
};

const KIND_LABEL: Record<EstimateKind, string> = {
  ESTIMATE: "Estimate",
  BOQ: "BOQ",
  QUOTATION: "Quotation",
};

const KIND_TONE: Record<EstimateKind, string> = {
  ESTIMATE: "bg-emerald-50 text-emerald-800 border-emerald-200",
  BOQ: "bg-sky-50 text-sky-800 border-sky-200",
  QUOTATION: "bg-violet-50 text-violet-800 border-violet-200",
};

const normStatus = (row: Row): string =>
  String(pick(row, ["status", "state"]) || "DRAFT").toUpperCase().replace(/[\s-]+/g, "_");

const statusLabel = (status: string): string =>
  status
    .toLowerCase()
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");

const statusTone = (status: string): string => {
  if (["APPROVED", "PAID", "CONVERTED", "INVOICED", "DELIVERED", "COMPLETED", "ACCEPTED"].includes(status))
    return "bg-emerald-50 text-emerald-800 border-emerald-200";
  if (["SENT", "PENDING", "PARTIAL", "PARTIALLY_PAID", "ISSUED", "OPEN", "UNPAID"].includes(status))
    return "bg-amber-50 text-amber-800 border-amber-200";
  if (["REJECTED", "EXPIRED", "CANCELLED", "CANCELED", "VOID", "OVERDUE"].includes(status))
    return "bg-rose-50 text-rose-800 border-rose-200";
  return "bg-zinc-100 text-zinc-700 border-zinc-200";
};

const itemsOf = (row: Row): Row[] =>
  asArray(pick(row, ["items", "lineItems", "lines", "boqItems"]), []);

const itemQty = (item: Row) => num(pick(item, ["qty", "quantity", "plannedQty"]));
const itemRate = (item: Row) => num(pick(item, ["rate", "unitRate", "price", "unitPrice"]));
const itemAmount = (item: Row) => {
  const explicit = pick(item, ["amount", "total", "lineTotal"]);
  return explicit !== undefined ? num(explicit) : itemQty(item) * itemRate(item);
};

const totalOf = (row: Row): number => {
  const explicit = pick(row, ["total", "grandTotal", "totalAmount", "amount", "value"]);
  if (explicit !== undefined) return num(explicit);
  return itemsOf(row).reduce((sum, i) => sum + itemAmount(i), 0);
};

const customerNameOf = (row: Row): string =>
  String(
    pick(row, ["customerName", "clientName", "partyName"]) ||
      row?.customer?.name ||
      row?.client?.name ||
      "—"
  );

const docNumberOf = (row: Row, fallbackPrefix: string): string =>
  String(
    pick(row, [
      "number",
      "estimateNumber",
      "quotationNumber",
      "invoiceNumber",
      "challanNumber",
      "receiptNumber",
      "orderNumber",
      "returnNumber",
      "code",
      "reference",
      "refNumber",
    ]) || `${fallbackPrefix}-${String(row?.id || "").slice(-6).toUpperCase() || "—"}`
  );

const paidOf = (invoice: Row): number =>
  num(pick(invoice, ["paidAmount", "amountPaid", "paid", "receivedAmount"]));

const balanceOf = (invoice: Row): number => {
  const explicit = pick(invoice, ["balanceDue", "balance", "outstanding", "dueAmount", "remaining"]);
  if (explicit !== undefined) return num(explicit);
  return Math.max(0, totalOf(invoice) - paidOf(invoice));
};

type InvoiceSource = "direct" | "project" | "job" | "estimate" | "challan" | "sale_order";

const sourceOf = (invoice: Row): InvoiceSource => {
  const raw = String(pick(invoice, ["source", "sourceType", "origin", "invoiceSource"]) || "").toLowerCase();
  if (raw.includes("project")) return "project";
  if (raw.includes("job")) return "job";
  if (raw.includes("sale_order") || raw.includes("sale order")) return "sale_order";
  if (raw.includes("challan") || raw.includes("delivery")) return "challan";
  if (raw.includes("estimate") || raw.includes("quotation") || raw.includes("boq")) return "estimate";
  if (raw.includes("direct") || raw.includes("manual")) return "direct";
  if (pick(invoice, ["challanId", "deliveryChallanId"])) return "challan";
  if (pick(invoice, ["estimateId", "quotationId"])) return "estimate";
  if (pick(invoice, ["projectId"])) return "project";
  if (pick(invoice, ["jobId"])) return "job";
  return "direct";
};

const SOURCE_META: Record<InvoiceSource, { label: string; tone: string }> = {
  direct: { label: "Direct", tone: "bg-zinc-100 text-zinc-700 border-zinc-200" },
  project: { label: "Project", tone: "bg-sky-50 text-sky-800 border-sky-200" },
  job: { label: "Job", tone: "bg-amber-50 text-amber-800 border-amber-200" },
  estimate: { label: "Estimate", tone: "bg-emerald-50 text-emerald-800 border-emerald-200" },
  challan: { label: "Challan", tone: "bg-violet-50 text-violet-800 border-violet-200" },
  sale_order: { label: "Sale Order", tone: "bg-teal-50 text-teal-800 border-teal-200" },
};

const OPEN_STATUSES = ["DRAFT", "SENT", "PENDING", "APPROVED", "OPEN", "ISSUED"];

function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  return (
    <span className={cn("inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap", tone)}>
      {children}
    </span>
  );
}

function EmptyState({ icon: Icon, title, hint, action }: { icon: any; title: string; hint: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center px-6 py-14">
      <div className="w-12 h-12 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center mb-3">
        <Icon className="w-5 h-5 text-[#0D7A5F]" />
      </div>
      <p className="text-sm font-bold text-[#18181B]">{title}</p>
      <p className="text-xs text-[#71717A] mt-1 max-w-sm">{hint}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

interface DraftItem {
  description: string;
  unit: string;
  qty: string;
  rate: string;
  productId: string;
  // BOQ fixed columns (2026-12-27)
  section: string;
  itemNo: string;
  materialRate: string;
  labourRate: string;
  model: string;
  capacity: string;
  taxPercent: string;
  lineNotes: string;
}

const blankItem = (): DraftItem => ({
  description: "", unit: "unit", qty: "1", rate: "", productId: "",
  section: "", itemNo: "", materialRate: "", labourRate: "",
  model: "", capacity: "", taxPercent: "", lineNotes: "",
});

const draftFromRow = (item: Row): DraftItem => ({
  ...blankItem(),
  description: String(pick(item, ["description", "name"]) || ""),
  unit: String(pick(item, ["unit"]) || "unit"),
  qty: String(itemQty(item) || 1),
  rate: String(itemRate(item) || ""),
  productId: String(pick(item, ["productId"]) || ""),
  section: String(item.section || ""),
  itemNo: String(item.itemNo || ""),
  materialRate: item.materialRate === null || item.materialRate === undefined ? "" : String(item.materialRate),
  labourRate: item.labourRate === null || item.labourRate === undefined ? "" : String(item.labourRate),
  model: String(item.model || ""),
  capacity: String(item.capacity || ""),
  taxPercent: item.taxPercent === null || item.taxPercent === undefined ? "" : String(item.taxPercent),
  lineNotes: String(item.lineNotes || ""),
});

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export default function EstimatesWorkspace({ section }: { section: string }) {
  const meta = estimateSectionBySlug(section) || estimateSectionBySlug("overview")!;
  const { hasPermission, activeRole: role } = useRole();

  const canView = canSeeEstimateSection(meta, hasPermission);
  const canCreate = hasPermission("estimates.create");
  const canConvert = hasPermission("estimates.convert");
  const canInvoiceCreate = hasPermission("invoices.create");
  const canInvoice = canInvoiceCreate || canConvert;
  const canReceipt = hasPermission("receipts.create");
  const canChallan =
    (hasPermission("challans.create") || canConvert) && (canCreate || canInvoiceCreate);
  const canApprove = hasPermission("estimates.approve");
  const canPostEntries = hasPermission("accounts.post_entries");

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [estimates, setEstimates] = useState<Row[]>([]);
  const [invoices, setInvoices] = useState<Row[]>([]);
  const [challans, setChallans] = useState<Row[]>([]);
  const [payments, setPayments] = useState<Row[]>([]);
  const [saleOrders, setSaleOrders] = useState<Row[]>([]);
  const [products, setProducts] = useState<Row[]>([]);
  const [scope, setScope] = useState<"all" | "mine">("all");
  const [customers, setCustomers] = useState<Row[]>([]);
  const [customersLoaded, setCustomersLoaded] = useState(false);

  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<"ALL" | "ESTIMATE" | "QUOTATION" | "BOQ">(() => { const k = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("kind") : null; return k === "QUOTATION" || k === "ESTIMATE" || k === "BOQ" ? k : "ALL"; });
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [sourceFilter, setSourceFilter] = useState<"ALL" | InvoiceSource>("ALL");
  const [highlightId, setHighlightId] = useState<string | null>(null);

  const [busy, setBusy] = useState<string | null>(null);
  const [detail, setDetail] = useState<Row | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [pendingConvert, setPendingConvert] = useState<string | null>(null);
  const [conversionLink, setConversionLink] = useState<{ label: string; href: string } | null>(null);

  // Create estimate / BOQ / quotation / direct-invoice drawer
  const [createMode, setCreateMode] = useState<
    | { type: "estimate"; kind: EstimateKind }
    | { type: "direct_invoice" }
    | null
  >(null);
  const [formKind, setFormKind] = useState<EstimateKind>("ESTIMATE");
  const [formCustomerId, setFormCustomerId] = useState("");
  const [formCustomerName, setFormCustomerName] = useState("");
  const [formSite, setFormSite] = useState("");
  const [formValidUntil, setFormValidUntil] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const [formDiscountPercent, setFormDiscountPercent] = useState("");
  const [formTaxRate, setFormTaxRate] = useState("");
  // GST + BOQ template fields (2026-12-27)
  const [formGstMode, setFormGstMode] = useState<GstMode>("none");
  const [formTaxLabel, setFormTaxLabel] = useState("GST");
  const [formTerms, setFormTerms] = useState("");
  const [formShowMaterialLabour, setFormShowMaterialLabour] = useState(true);
  const [formShowModelTr, setFormShowModelTr] = useState(true);
  const [formPreparedBy, setFormPreparedBy] = useState("");
  const [formCheckedBy, setFormCheckedBy] = useState("");
  const [formVerifiedBy, setFormVerifiedBy] = useState("");
  const [boqTemplate, setBoqTemplate] = useState<BoqTemplateSettings>({ ...DEFAULT_BOQ_TEMPLATE });
  const [editingId, setEditingId] = useState<string | null>(null);
  // Synchronous double-click guard + per-form idempotency key (QA04 D2):
  // React state (busy) flushes too late to stop two synchronous clicks.
  const submitGuardRef = useRef(false);
  const idempotencyRef = useRef("");
  const [formItems, setFormItems] = useState<DraftItem[]>([blankItem()]);
  const [formError, setFormError] = useState<string | null>(null);
  // LightCloud parity fields (checklist #35-#39, #41): salesman, reference,
  // place of supply, project, attachments persist via estimateParity notes
  // footer until the schema batch adds real columns.
  const [formSalesman, setFormSalesman] = useState("");
  const [formReferenceNo, setFormReferenceNo] = useState("");
  const [formPlaceOfSupply, setFormPlaceOfSupply] = useState("Punjab");
  const [formProjectId, setFormProjectId] = useState("");
  const [formAttachments, setFormAttachments] = useState<ParityAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [showCustomerDetails, setShowCustomerDetails] = useState(false);
  const [formProjects, setFormProjects] = useState<Row[]>([]);
  const [formProjectsState, setFormProjectsState] = useState<"idle" | "loaded" | "unavailable">("idle");
  const [scanSku, setScanSku] = useState("");
  const [scanMessage, setScanMessage] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragArmed, setDragArmed] = useState<number | null>(null);
  // Inline new-customer creation without leaving the estimate (#36)
  const [newCustomerOpen, setNewCustomerOpen] = useState(false);
  const [ncName, setNcName] = useState("");
  const [ncPhone, setNcPhone] = useState("");
  const [ncEmail, setNcEmail] = useState("");
  const [ncAddress, setNcAddress] = useState("");
  const [ncError, setNcError] = useState<string | null>(null);
  const [ncExisting, setNcExisting] = useState<Row | null>(null);
  const [ncBusy, setNcBusy] = useState(false);

  // Record-payment drawer
  const [payInvoice, setPayInvoice] = useState<Row | null>(null);
  const [payAmount, setPayAmount] = useState("");
  const [payMethod, setPayMethod] = useState("cash");
  const [payReference, setPayReference] = useState("");
  const [payError, setPayError] = useState<string | null>(null);

  // Create-challan drawer
  const [challanOpen, setChallanOpen] = useState(false);
  const [challanEstimateId, setChallanEstimateId] = useState("");
  const [challanNotes, setChallanNotes] = useState("");
  const [challanDate, setChallanDate] = useState("");
  const [challanError, setChallanError] = useState<string | null>(null);

  // Partial quantities per source line (estimate detail / sale order drawer)
  const [lineQty, setLineQty] = useState<Record<string, string>>({});
  const [soDetail, setSoDetail] = useState<Row | null>(null);
  const [soQty, setSoQty] = useState<Record<string, string>>({});
  const [sourceJobId, setSourceJobId] = useState("");
  const [sourceJobLabel, setSourceJobLabel] = useState("");

  // Return / credit note drawer (under invoices)
  const [returnInvoice, setReturnInvoice] = useState<Row | null>(null);
  const [returnQty, setReturnQty] = useState<Record<string, string>>({});
  const [returnRestock, setReturnRestock] = useState<Record<string, boolean>>({});
  const [returnReason, setReturnReason] = useState("");
  const [returnError, setReturnError] = useState<string | null>(null);

  const post = useCallback(async (payload: Row): Promise<any> => {
    const res = await fetch("/api/estimates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err: any = new Error(data?.error || data?.message || `Request failed (${res.status})`);
      err.code = data?.code;
      err.status = res.status;
      throw err;
    }
    return data;
  }, []);

  // Expired estimate (policy=block): manager override reason prompt,
  // then one retry carrying expiredOverrideReason. Cancel rethrows.
  const postWithExpiredOverride = useCallback(async (payload: Row): Promise<any> => {
    try {
      const data = await post(payload);
      if (data?.warning) toastNotify.error(data.warning);
      return data;
    } catch (e: any) {
      if (e?.code !== "ESTIMATE_EXPIRED") throw e;
      const reason = window.prompt(
        `${e.message}\n\nManager override reason (recorded on the estimate):`,
        ""
      );
      if (!reason || reason.trim().length < 3) throw e;
      const data = await post({ ...payload, expiredOverrideReason: reason.trim() });
      if (data?.warning) toastNotify.error(data.warning);
      return data;
    }
  }, [post]);

  const loadAll = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    const mine = scope === "mine" ? "&mine=1" : "";
    const views: { view: string; keys: string[]; set: (rows: Row[]) => void; suffix?: string }[] = [
      { view: "list", keys: ["estimates", "documents"], set: setEstimates, suffix: mine },
      { view: "invoices", keys: ["invoices"], set: setInvoices, suffix: mine },
      { view: "challans", keys: ["challans", "deliveryChallans"], set: setChallans, suffix: mine },
      { view: "payments", keys: ["payments", "receipts"], set: setPayments },
      { view: "sale-orders", keys: ["saleOrders"], set: setSaleOrders, suffix: mine },
    ];
    const errors: string[] = [];
    await Promise.all(
      views.map(async ({ view, keys, set, suffix }) => {
        try {
          const res = await fetch(`/api/estimates?view=${view}${suffix || ""}`);
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error(data?.error || data?.message || `${view} failed (${res.status})`);
          set(asArray(data, keys));
        } catch (e: any) {
          errors.push(e?.message || `Could not load ${view}`);
        }
      })
    );
    setLoadErrors(errors);
    setLoading(false);
    setRefreshing(false);
  }, [scope]);

  const loadProducts = useCallback(async () => {
    try {
      const res = await fetch("/api/estimates?view=products");
      const data = await res.json().catch(() => null);
      if (res.ok) setProducts(asArray(data, ["products"]));
    } catch {}
  }, []);

  useEffect(() => {
    loadProducts();
    fetch("/api/estimates?view=boq-template")
      .then((r) => r.json())
      .then((d) => { if (d?.boqTemplate) setBoqTemplate(normalizeBoqTemplateSettings(d.boqTemplate)); })
      .catch(() => {});
  }, [loadProducts]);

  const loadCustomers = useCallback(async () => {
    if (customersLoaded) return;
    try {
      const res = await fetch("/api/customers");
      const data = await res.json().catch(() => null);
      if (res.ok) setCustomers(asArray(data, ["customers"]));
    } catch {
      /* picker falls back to free-text customer name */
    } finally {
      setCustomersLoaded(true);
    }
  }, [customersLoaded]);

  useEffect(() => {
    loadAll();
    // Deep links: ?estimate=<id> opens the detail drawer;
    // ?invoice=<id> / ?challan=<id> highlight the row (back-links).
    try {
      const params = new URLSearchParams(window.location.search);
      const estimateId = params.get("estimate");
      const invoiceId = params.get("invoice");
      const challanId = params.get("challan");
      if (invoiceId) setHighlightId(invoiceId);
      if (challanId) setHighlightId(challanId);
      if (estimateId) {
        setHighlightId(estimateId);
        openDetail({ id: estimateId });
      }
      // Deep link: ?create=boq|estimate|quotation opens the create drawer
      // with that kind preselected (Projects > BOQ "Create New BOQ" lands here).
      const jobIdParam = params.get("jobId") || params.get("sourceJobId");
      if (jobIdParam && canCreate) {
        fetch(`/api/estimates?view=job-prefill&id=${encodeURIComponent(jobIdParam)}`)
          .then((r) => r.json())
          .then((d) => {
            if (d?.job) {
              openCreate({ type: "estimate", kind: "ESTIMATE" });
              setSourceJobId(d.job.id);
              setSourceJobLabel(d.job.jobNumber || "");
              setFormCustomerId(d.job.customerId || "");
              setFormCustomerName(d.job.customerName || "");
              setFormSite(d.job.siteAddress || "");
              if (Array.isArray(d.job.items) && d.job.items.length)
                setFormItems(
                  d.job.items.map((i: Row) => ({
                    ...blankItem(),
                    description: String(i.description || ""),
                    unit: String(i.unit || "job"),
                    qty: String(i.quantity ?? 1),
                    rate: String(i.unitRate ?? ""),
                  }))
                );
            }
          })
          .catch(() => toastNotify.error("Could not load that job to prefill the estimate"));
      }
      const createKind = (params.get("create") || "").toUpperCase();
      if (["BOQ", "ESTIMATE", "QUOTATION"].includes(createKind)) {
        if (canCreate) {
          if (createKind === "BOQ") setKindFilter("BOQ");
          openCreate({ type: "estimate", kind: createKind as EstimateKind });
        } else {
          // Never a silent no-op (F-04): explain why nothing opened.
          toastNotify.error(
            `You need the estimates.create permission to create a ${createKind === "BOQ" ? "BOQ" : createKind.toLowerCase()} — ask an admin to grant it in Settings → Roles`
          );
        }
        const url = new URL(window.location.href);
        url.searchParams.delete("create");
        window.history.replaceState(null, "", url.toString());
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAll]);

  // -- derived -------------------------------------------------------------
  // One list for estimate / quotation / BOQ (client #155), kind chip filters.
  const estimateRows = estimates;
  const quotationRows = useMemo(
    () => estimates.filter((r) => normKind(r) === "QUOTATION"),
    [estimates]
  );

  const matchesSearch = useCallback(
    (row: Row, prefix: string) => {
      if (!search.trim()) return true;
      const q = search.trim().toLowerCase();
      const parity = parseParityNotes(row.notes).meta;
      return (
        docNumberOf(row, prefix).toLowerCase().includes(q) ||
        customerNameOf(row).toLowerCase().includes(q) ||
        parity.salesman.toLowerCase().includes(q) ||
        parity.referenceNo.toLowerCase().includes(q) ||
        String(row.createdByName || "").toLowerCase().includes(q) ||
        String(pick(row, ["siteAddress", "address"]) || "").toLowerCase().includes(q)
      );
    },
    [search]
  );

  const visibleEstimates = useMemo(() => {
    const base = estimateRows;
    return base.filter((r) => {
      if (meta.slug === "estimates" && kindFilter !== "ALL" && normKind(r) !== kindFilter) return false;
      if (statusFilter !== "ALL" && normStatus(r) !== statusFilter) return false;
      return matchesSearch(r, "EST");
    });
  }, [meta.slug, quotationRows, estimateRows, kindFilter, statusFilter, matchesSearch]);

  const visibleInvoices = useMemo(
    () =>
      invoices.filter((r) => {
        if (sourceFilter !== "ALL" && sourceOf(r) !== sourceFilter) return false;
        if (statusFilter !== "ALL" && normStatus(r) !== statusFilter) return false;
        return matchesSearch(r, "INV");
      }),
    [invoices, sourceFilter, statusFilter, matchesSearch]
  );

  const visibleChallans = useMemo(
    () => challans.filter((r) => matchesSearch(r, "DC")),
    [challans, matchesSearch]
  );
  const visibleSaleOrders = useMemo(
    () => saleOrders.filter((r) => matchesSearch(r, "SO")),
    [saleOrders, matchesSearch]
  );
  const visiblePayments = useMemo(
    () =>
      payments.filter((r) => {
        if (!search.trim()) return true;
        const q = search.trim().toLowerCase();
        return (
          docNumberOf(r, "RCT").toLowerCase().includes(q) ||
          customerNameOf(r).toLowerCase().includes(q) ||
          String(pick(r, ["invoiceNumber", "method", "reference"]) || "").toLowerCase().includes(q)
        );
      }),
    [payments, search]
  );

  const kpis = useMemo(() => {
    const openEstimates = estimates.filter((r) => OPEN_STATUSES.includes(normStatus(r)));
    const outstanding = invoices.reduce((s, i) => s + balanceOf(i), 0);
    const collected = payments.reduce((s, p) => s + num(pick(p, ["amount", "total"])), 0);
    const pendingChallans = challans.filter(
      (c) => !pick(c, ["invoiceId"]) && !["INVOICED", "CANCELLED", "CANCELED"].includes(normStatus(c))
    );
    return {
      openCount: openEstimates.length,
      openValue: openEstimates.reduce((s, r) => s + totalOf(r), 0),
      quotationCount: quotationRows.filter((r) => OPEN_STATUSES.includes(normStatus(r))).length,
      outstanding,
      outstandingCount: invoices.filter((i) => balanceOf(i) > 0).length,
      collected,
      receiptCount: payments.length,
      pendingChallans: pendingChallans.length,
    };
  }, [estimates, invoices, payments, challans, quotationRows]);

  // -- actions -------------------------------------------------------------
  async function openDetail(row: Row) {
    setDetail(row);
    setPendingConvert(null);
    setConversionLink(null);
    const defaults: Record<string, string> = {};
    for (const i of itemsOf(row)) {
      const remaining = Math.max(0, itemQty(i) - num(i.qtyInvoiced));
      if (i.id) defaults[i.id] = String(remaining);
    }
    setLineQty(defaults);
    if (!row?.id) return;
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/estimates?view=detail&id=${encodeURIComponent(row.id)}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data && !data.error) {
        const full = data.estimate || data.document || data.data || data;
        if (full && typeof full === "object") {
          setDetail({ ...row, ...full });
          const defaults: Record<string, string> = {};
          for (const i of itemsOf(full)) {
            const remaining = Math.max(0, itemQty(i) - num(i.qtyInvoiced));
            if (i.id) defaults[i.id] = String(remaining);
          }
          setLineQty((prev) => ({ ...defaults, ...prev }));
        }
      }
    } catch {
      /* list row already shown; detail fetch is an enrichment */
    } finally {
      setDetailLoading(false);
    }
  }

  async function refreshDetail(id: string) {
    try {
      const res = await fetch(`/api/estimates?view=detail&id=${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data && !data.error) {
        const full = data.estimate || data.document || data.data || data;
        if (full && typeof full === "object") setDetail((prev) => ({ ...(prev || {}), ...full }));
      }
    } catch {}
  }

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (e: any) {
      toastNotify.error(e?.message || "Something went wrong");
    } finally {
      setBusy(null);
    }
  }

  const updateStatus = (row: Row, status: string) =>
    runAction(`status-${status}`, async () => {
      await postWithExpiredOverride({ action: "update_status", id: row.id, estimateId: row.id, status });
      toastNotify.success(`${docNumberOf(row, "EST")} marked ${statusLabel(status)}`);
      await loadAll(true);
      if (detail?.id === row.id) await refreshDetail(row.id);
    });

  const convert = (row: Row, action: string, label: string, extra: Row = {}) =>
    runAction(action, async () => {
      const data = await postWithExpiredOverride({ action, id: row.id, estimateId: row.id, ...extra });
      setPendingConvert(null);
      const projectId = pick(data, ["projectId"]) || data?.project?.id;
      const jobId = pick(data, ["jobId"]) || data?.job?.id;
      const invoiceId = pick(data, ["invoiceId"]) || data?.invoice?.id;
      const challanId = pick(data, ["challanId", "deliveryChallanId"]) || data?.challan?.id;
      if (action === "convert_project" && projectId)
        setConversionLink({ label: "Open the new project", href: `/projects?project=${encodeURIComponent(projectId)}` });
      else if (action === "convert_job" && jobId)
        setConversionLink({ label: "Open the new job", href: `/jobs/${encodeURIComponent(jobId)}` });
      else if (action === "convert_invoice" && invoiceId)
        setConversionLink({ label: "View invoice", href: `/estimates/invoices?invoice=${encodeURIComponent(invoiceId)}` });
      else if (action === "create_challan" && challanId)
        setConversionLink({ label: "View delivery challan", href: `/estimates/delivery-challans?challan=${encodeURIComponent(challanId)}` });
      else if (action === "convert_sale_order")
        setConversionLink({ label: "View sale orders", href: "/estimates/sale-orders" });
      else if (action === "convert_invoice")
        setConversionLink({ label: "View invoices", href: "/estimates/invoices" });
      else if (action === "create_challan")
        setConversionLink({ label: "View delivery challans", href: "/estimates/delivery-challans" });
      toastNotify.success(label);
      await loadAll(true);
      if (detail?.id === row.id) await refreshDetail(row.id);
    });

  const challanToInvoice = (challan: Row) =>
    runAction(`challan-invoice-${challan.id}`, async () => {
      const data = await post({ action: "challan_to_invoice", id: challan.id, challanId: challan.id });
      const invoiceId = pick(data, ["invoiceId"]) || data?.invoice?.id;
      toastNotify.success(`Invoice created from ${docNumberOf(challan, "DC")}`);
      await loadAll(true);
      if (invoiceId) {
        window.location.href = `/estimates/invoices?invoice=${encodeURIComponent(invoiceId)}`;
      }
    });

  const selectedLines = (row: Row, qtyMap: Record<string, string>, counter: string) =>
    itemsOf(row)
      .map((i) => ({
        sourceItemId: i.id,
        quantity: num(qtyMap[i.id] ?? Math.max(0, itemQty(i) - num(i[counter]))),
      }))
      .filter((l) => l.sourceItemId && l.quantity > 0);

  function openSaleOrder(row: Row) {
    setSoDetail(row);
    const defaults: Record<string, string> = {};
    for (const i of itemsOf(row)) {
      if (i.id) defaults[i.id] = String(Math.max(0, itemQty(i) - num(i.qtyInvoiced)));
    }
    setSoQty(defaults);
  }

  const saleOrderAction = (action: string, label: string) => {
    if (!soDetail) return;
    const counter = action === "sale_order_to_challan" ? "qtyDelivered" : "qtyInvoiced";
    const items = selectedLines(soDetail, soQty, counter);
    if (items.length === 0) return toastNotify.error("Enter a quantity above zero on at least one line.");
    return runAction(action, async () => {
      await post({ action, saleOrderId: soDetail.id, id: soDetail.id, items });
      toastNotify.success(label);
      setSoDetail(null);
      await loadAll(true);
    });
  };

  const invoiceToChallan = (invoice: Row) =>
    runAction(`invoice-challan-${invoice.id}`, async () => {
      const data = await post({ action: "invoice_to_challan", invoiceId: invoice.id, id: invoice.id });
      toastNotify.success(`Delivery challan ${data?.challan?.challanNumber || ""} created — stock was already deducted on the invoice, not deducted again`);
      await loadAll(true);
    });

  function openReturn(invoice: Row) {
    setReturnInvoice(invoice);
    setReturnQty({});
    const restock: Record<string, boolean> = {};
    for (const i of itemsOf(invoice)) if (i.id) restock[i.id] = Boolean(i.productId);
    setReturnRestock(restock);
    setReturnReason("");
    setReturnError(null);
  }

  async function submitReturn() {
    if (!returnInvoice) return;
    const lines = itemsOf(returnInvoice)
      .map((i) => ({
        invoiceItemId: i.id,
        quantity: num(returnQty[i.id]),
        restock: returnRestock[i.id] !== false,
      }))
      .filter((l) => l.invoiceItemId && l.quantity > 0);
    if (lines.length === 0) return setReturnError("Enter a return quantity on at least one line.");
    if (returnReason.trim().length < 3) return setReturnError("A reason is required for a credit note.");
    setReturnError(null);
    await runAction("create-return", async () => {
      const data = await post({
        action: "create_sales_return",
        invoiceId: returnInvoice.id,
        lines,
        reason: returnReason.trim(),
      });
      toastNotify.success(`Return ${data?.salesReturn?.returnNumber || ""} posted (${data?.creditNoteNumber || "credit note"})`);
      setReturnInvoice(null);
      await loadAll(true);
    });
  }

  const loadFormProjects = useCallback(async () => {
    if (formProjectsState !== "idle") return;
    try {
      const res = await fetch("/api/projects?limit=200");
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error("projects unavailable");
      setFormProjects(asArray(data, ["projects"]));
      setFormProjectsState("loaded");
    } catch {
      // No projects.view (e.g. salesman): the selector hides, never blocks.
      setFormProjectsState("unavailable");
    }
  }, [formProjectsState]);


  // Duplicate (LightCloud menu parity): review-first prefill, never silent copy.
  function duplicateInvoice(invoice: Row) {
    const sourceItems = itemsOf(invoice);
    setEditingId(null);
    idempotencyRef.current =
      typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    setFormDiscountPercent(num(invoice.discountAmount) > 0 && num(invoice.subtotal) > 0 ? String(Math.round((num(invoice.discountAmount) / num(invoice.subtotal)) * 10000) / 100) : "");
    setFormTaxRate(num(invoice.taxRate) > 0 ? String(num(invoice.taxRate)) : "");
    setFormGstMode(num(invoice.taxRate) > 0 ? "exclusive" : "none");
    setFormTerms("");
    setCreateMode({ type: "direct_invoice" });
    setFormCustomerId(String(pick(invoice, ["customerId"]) || ""));
    setFormCustomerName(customerNameOf(invoice) === "—" ? "" : customerNameOf(invoice));
    setFormSite(String(pick(invoice, ["siteAddress", "address"]) || ""));
    setFormValidUntil("");
    setFormNotes(`Duplicate of ${docNumberOf(invoice, "INV")}`);
    setFormItems(
      sourceItems.length > 0
        ? sourceItems.map((item) => draftFromRow(item))
        : [{ ...blankItem(), description: String(pick(invoice, ["description"]) || ""), qty: "1", rate: String(totalOf(invoice) || "") }]
    );
    setFormError(null);
    loadCustomers();
    loadProducts();
    toastNotify.success(`Copy of ${docNumberOf(invoice, "INV")} ready — review and create when correct`);
  }

  function openCreate(mode: { type: "estimate"; kind: EstimateKind } | { type: "direct_invoice" }) {
    setEditingId(null);
    idempotencyRef.current =
      typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    setCreateMode(mode);
    if (mode.type === "estimate") setFormKind(mode.kind);
    setFormCustomerId("");
    setFormCustomerName("");
    setFormSite("");
    // Expiry date (#38): LightCloud-style default validity, 30 days PKT.
    setFormValidUntil(mode.type === "estimate" ? defaultExpiryDate(30) : "");
    setFormNotes("");
    setFormDiscountPercent("");
    setFormGstMode(mode.type === "estimate" ? boqTemplate.defaultGstMode : "none");
    setFormTaxRate(
      mode.type === "estimate" && boqTemplate.defaultGstMode !== "none"
        ? String(boqTemplate.defaultTaxRate || 18)
        : ""
    );
    setFormTaxLabel(boqTemplate.taxLabel || "GST");
    setFormTerms(mode.type === "estimate" ? boqTemplate.terms || "" : "");
    setFormShowMaterialLabour(boqTemplate.showMaterialLabour);
    setFormShowModelTr(boqTemplate.showModelTr);
    setFormPreparedBy("");
    setFormCheckedBy("");
    setFormVerifiedBy("");
    setFormItems([blankItem()]);
    setFormError(null);
    setFormSalesman("");
    setFormReferenceNo("");
    setFormPlaceOfSupply("Punjab");
    setFormProjectId("");
    setFormAttachments([]);
    setAttachmentError(null);
    setShowCustomerDetails(false);
    setScanSku("");
    setScanMessage(null);
    setNewCustomerOpen(false);
    setNcError(null);
    setNcExisting(null);
    setSourceJobId("");
    setSourceJobLabel("");
    loadCustomers();
    loadProducts();
    loadFormProjects();
  }

  const salesmanOptions = useMemo(
    () =>
      Array.from(
        new Set(
          customers
            .map((c) => String(c.salesmanName || "").trim())
            .filter(Boolean)
        )
      ).sort(),
    [customers]
  );

  const selectedCustomer = customers.find((c) => c.id === formCustomerId) || null;

  async function submitInlineCustomer() {
    setNcError(null);
    setNcExisting(null);
    if (!ncName.trim()) return setNcError("Customer name is required.");
    if (ncPhone.replace(/\D/g, "").length !== 11)
      return setNcError("Phone must be exactly 11 digits (e.g. 03001234567).");
    if (!ncAddress.trim()) return setNcError("Address is required.");
    setNcBusy(true);
    try {
      const res = await fetch("/api/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: ncName.trim(),
          phone: ncPhone.trim(),
          email: ncEmail.trim() || null,
          addressText: ncAddress.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 409 && data?.existingCustomer) {
        setNcExisting(data.existingCustomer);
        setNcError(data.error || "A customer with this phone already exists.");
        return;
      }
      if (!res.ok)
        throw new Error(
          data?.error ||
            `Could not create customer (${res.status}). You may need the jobs.create_customer permission — the estimate lines are kept.`
        );
      const created = data?.customer || data;
      setCustomers((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      setFormCustomerId(created.id);
      setFormCustomerName(created.name || ncName.trim());
      if (!formSite && created.addressText) setFormSite(created.addressText);
      setNewCustomerOpen(false);
      setNcName(""); setNcPhone(""); setNcEmail(""); setNcAddress("");
      toastNotify.success(`Customer ${created.name} created and selected`);
    } catch (e: any) {
      setNcError(e?.message || "Could not create customer.");
    } finally {
      setNcBusy(false);
    }
  }

  function useExistingCustomer() {
    if (!ncExisting) return;
    const row = customers.find((c) => c.id === ncExisting.id) || {
      id: ncExisting.id,
      name: ncExisting.name,
      phone: ncExisting.phone,
    };
    setCustomers((prev) => [row, ...prev.filter((c) => c.id !== row.id)]);
    setFormCustomerId(row.id);
    setFormCustomerName(row.name || "");
    setNewCustomerOpen(false);
    setNcExisting(null);
    setNcError(null);
  }

  async function addAttachments(files: FileList | null) {
    if (!files || files.length === 0) return;
    setAttachmentError(null);
    const next = [...formAttachments];
    for (const file of Array.from(files)) {
      if (next.length >= MAX_ATTACHMENTS) {
        setAttachmentError(`At most ${MAX_ATTACHMENTS} attachments per document.`);
        break;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(file);
      }).catch(() => "");
      if (!isSafeAttachmentDataUrl(dataUrl)) {
        setAttachmentError(
          `"${file.name}" is not a supported attachment — use a JPG/PNG/WebP image or PDF.`
        );
        continue;
      }
      if (
        next.reduce((sum, a) => sum + a.dataUrl.length, 0) + dataUrl.length >
        MAX_ATTACHMENT_TOTAL_CHARS
      ) {
        setAttachmentError(
          "Attachments are too large in total (about 250 KB max until file storage lands). Compress the image or attach a smaller PDF."
        );
        continue;
      }
      next.push({ name: file.name, dataUrl });
    }
    setFormAttachments(next);
  }

  function addScannedSku() {
    const code = scanSku.trim().toLowerCase();
    if (!code) return;
    const product = products.find(
      (x) => String(x.sku || "").trim().toLowerCase() === code
    );
    if (!product) {
      setScanMessage(`No warehouse product with SKU "${scanSku.trim()}". Check the code or pick from the line dropdown.`);
      return;
    }
    setFormItems((prev) => {
      const blankIdx = prev.findIndex((i) => !i.description.trim() && !i.productId);
      const line: DraftItem = {
        ...blankItem(),
        description: String(product.name || ""),
        unit: String(product.unit || "unit"),
        qty: "1",
        rate: num(product.unitPrice) > 0 ? String(product.unitPrice) : "",
        productId: product.id,
      };
      if (blankIdx >= 0) return prev.map((p, i) => (i === blankIdx ? line : p));
      return [...prev, line];
    });
    setScanSku("");
    setScanMessage(`Added ${product.sku} — ${product.name}.`);
  }

  function moveItem(from: number, to: number) {
    setFormItems((prev) => {
      if (to < 0 || to >= prev.length || from === to) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  }

  const formSubtotal = formItems.reduce(
    (s, i) => s + num(i.qty) * (num(i.rate) || num(i.materialRate) + num(i.labourRate)),
    0
  );
  const formGst = computeGstTotals(
    formSubtotal,
    num(formDiscountPercent),
    formGstMode,
    formTaxRate === "" ? 18 : num(formTaxRate)
  );
  const formDiscount = formGst.discountAmount;
  const formTax = formGst.taxAmount;
  const formTotal = formGst.total;

  function parityMeta() {
    const project = formProjects.find((pr) => pr.id === formProjectId);
    return {
      salesman: formSalesman,
      referenceNo: formReferenceNo,
      placeOfSupply: formPlaceOfSupply,
      projectId: formProjectId,
      projectName: project
        ? [project.projectNumber, project.name].filter(Boolean).join(" — ")
        : "",
      currency: "PKR",
      attachments: formAttachments,
    };
  }

  async function submitCreate() {
    if (!createMode || submitGuardRef.current) return;
    const customer = customers.find((c) => c.id === formCustomerId);
    const customerName = (customer?.name || formCustomerName).trim();
    const items = formItems
      .filter((i) => i.description.trim())
      .map((i) => ({
        description: i.description.trim(),
        unit: i.unit.trim() || "unit",
        qty: num(i.qty),
        rate: num(i.rate) || num(i.materialRate) + num(i.labourRate),
        amount: num(i.qty) * (num(i.rate) || num(i.materialRate) + num(i.labourRate)),
        section: i.section.trim() || null,
        itemNo: i.itemNo.trim() || undefined,
        materialRate: i.materialRate === "" ? null : num(i.materialRate),
        labourRate: i.labourRate === "" ? null : num(i.labourRate),
        model: i.model.trim() || undefined,
        capacity: i.capacity.trim() || undefined,
        taxPercent: i.taxPercent === "" ? null : num(i.taxPercent),
        lineNotes: i.lineNotes.trim() || undefined,
        ...(i.productId ? { productId: i.productId } : {}),
      }));
    const failCreate = (msg: string) => { setFormError(msg); toastNotify.error(msg); };
    if (!customerName) return failCreate("Pick a customer or type a customer name.");
    if (createMode.type === "estimate" && formValidUntil && formValidUntil < pktToday())
      return failCreate("Expiry date is in the past — pick a future expiry date.");
    if (items.length === 0) return failCreate("Add at least one line item with a description.");
    if (items.some((i) => i.qty <= 0)) return failCreate("Every line item needs a quantity above zero.");
    if (items.some((i) => i.rate < 0)) return failCreate("Rates cannot be negative.");
    if (num(formDiscountPercent) < 0 || num(formDiscountPercent) > 100)
      return failCreate("Discount % must be between 0 and 100.");
    if (formGstMode !== "none" && formTaxRate !== "" && (num(formTaxRate) < 0 || num(formTaxRate) > 100))
      return failCreate("GST % must be between 0 and 100 (blank tax = no GST).");
    if (items.some((i) => (i.materialRate ?? 0) < 0 || (i.labourRate ?? 0) < 0))
      return failCreate("Material / labour rates cannot be negative.");
    if (items.some((i) => i.taxPercent !== null && (i.taxPercent < 0 || i.taxPercent > 100)))
      return failCreate("Line Tax % must be between 0 and 100, or blank for no tax.");
    if (formTotal <= 0 && createMode.type === "direct_invoice")
      return failCreate("Invoice total must be above zero after discount.");
    setFormError(null);
    submitGuardRef.current = true;
    try {
    await runAction("create", async () => {
      if (createMode.type === "direct_invoice") {
        const data = await post({
          action: "create_invoice_direct",
          customerId: formCustomerId || null,
          customerName,
          siteAddress: formSite.trim() || null,
          notes: encodeParityNotes(formNotes, parityMeta()),
          ...(num(formDiscountPercent) > 0 ? { discountPercent: num(formDiscountPercent) } : {}),
          gstMode: formGstMode,
          taxRate: formGstMode === "none" ? 0 : formTaxRate === "" ? 18 : num(formTaxRate),
          items,
        });
        toastNotify.success("Direct invoice created");
        setCreateMode(null);
        await loadAll(true);
        const invoiceId = pick(data, ["invoiceId"]) || data?.invoice?.id || data?.id;
        if (invoiceId && meta.slug !== "invoices") {
          window.location.href = `/estimates/invoices?invoice=${encodeURIComponent(invoiceId)}`;
        } else if (invoiceId) {
          setHighlightId(invoiceId);
        }
      } else {
        const data = await post({
          action: editingId ? "update_estimate" : "create_estimate",
          ...(editingId ? { id: editingId } : { idempotencyKey: idempotencyRef.current }),
          ...(sourceJobId && !editingId ? { sourceJobId } : {}),
          kind: formKind.toLowerCase(),
          customerId: formCustomerId || null,
          customerName,
          siteAddress: formSite.trim() || null,
          validUntil: formValidUntil || null,
          notes: encodeParityNotes(formNotes, parityMeta()),
          discountPercent: num(formDiscountPercent),
          gstMode: formGstMode,
          taxRate: formGstMode === "none" ? 0 : formTaxRate === "" ? 18 : num(formTaxRate),
          taxLabel: formTaxLabel.trim() || "GST",
          terms: formTerms,
          showMaterialLabour: formShowMaterialLabour,
          showModelTr: formShowModelTr,
          preparedBy: formPreparedBy.trim(),
          checkedBy: formCheckedBy.trim(),
          verifiedBy: formVerifiedBy.trim(),
          items,
        });
        toastNotify.success(editingId ? `${KIND_LABEL[formKind]} updated` : `${KIND_LABEL[formKind]} created`);
        setEditingId(null);
        setCreateMode(null);
        await loadAll(true);
        const created = data?.estimate || data?.document || data;
        if (created?.id) openDetail(created);
      }
    });
    } finally {
      submitGuardRef.current = false;
    }
  }

  // Edit a draft estimate/BOQ/quotation (server enforces draft-only).
  function editEstimate(row: Row) {
    const parsed = parseParityNotes(row.notes);
    setEditingId(row.id);
    setCreateMode({ type: "estimate", kind: normKind(row) });
    setFormKind(normKind(row));
    setFormCustomerId(String(row.customerId || ""));
    setFormCustomerName(customerNameOf(row) === "—" ? "" : customerNameOf(row));
    setFormSite(String(pick(row, ["siteAddress", "address"]) || ""));
    setFormValidUntil(row.validUntil ? String(row.validUntil).slice(0, 10) : "");
    setFormNotes(parsed.userNotes);
    setFormDiscountPercent(num(row.discountPercent) > 0 ? String(num(row.discountPercent)) : "");
    setFormTaxRate(num(row.taxRate) > 0 ? String(num(row.taxRate)) : "");
    setFormGstMode(
      row.gstMode === "inclusive" || row.gstMode === "exclusive"
        ? row.gstMode
        : num(row.taxRate) > 0 ? "exclusive" : "none"
    );
    setFormTaxLabel(String(row.taxLabel || boqTemplate.taxLabel || "GST"));
    setFormTerms(String(row.terms ?? boqTemplate.terms ?? ""));
    setFormShowMaterialLabour(row.showMaterialLabour !== false);
    setFormShowModelTr(row.showModelTr !== false);
    setFormPreparedBy(String(row.preparedBy || ""));
    setFormCheckedBy(String(row.checkedBy || ""));
    setFormVerifiedBy(String(row.verifiedBy || ""));
    setFormSalesman(parsed.meta.salesman);
    setFormReferenceNo(parsed.meta.referenceNo);
    setFormPlaceOfSupply(parsed.meta.placeOfSupply || "Punjab");
    setFormProjectId(parsed.meta.projectId);
    setFormAttachments(parsed.meta.attachments);
    setFormItems(
      itemsOf(row).length > 0
        ? itemsOf(row).map((item) => draftFromRow(item))
        : [blankItem()]
    );
    setFormError(null);
    setDetail(null);
    loadCustomers();
    loadProducts();
    loadFormProjects();
  }

  const deleteEstimate = (row: Row) =>
    runAction("delete-estimate", async () => {
      if (!window.confirm(`Delete draft ${docNumberOf(row, "EST")}? This cannot be undone.`)) return;
      await post({ action: "delete_estimate", id: row.id });
      toastNotify.success(`${docNumberOf(row, "EST")} deleted`);
      setDetail(null);
      await loadAll(true);
    });

  // Print estimate/BOQ/SO/DC (invoice print already exists in its menu).
  function printDocument(row: Row, title: string, prefix: string) {
    const esc = (v: unknown) =>
      String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const items = itemsOf(row);
    const subtotal =
      num(pick(row, ["subtotalExclTax", "displaySubtotal"])) ||
      num(pick(row, ["subtotal", "subTotal"])) ||
      items.reduce((sum, i) => sum + itemAmount(i), 0);
    const discount = num(row.discountAmount);
    const tax = num(row.taxAmount);
    const taxLabel = String(row.taxLabel || "GST");
    const gstModeLabel = row.gstMode === "inclusive" ? "inclusive" : row.gstMode === "exclusive" ? "exclusive" : "";
    const terms = String(row.terms || "");
    let lastSection = "";
    const itemRows = items.map((i) => {
      const section = String(i.section || "");
      const sectionRow = section && section !== lastSection
        ? `<tr><td colspan="6" style="font-weight:800;background:#F4F4F5">${esc(section)}</td></tr>`
        : "";
      lastSection = section || lastSection;
      const extras = [
        i.model ? `Model: ${i.model}` : "",
        i.capacity ? `TR/Capacity: ${i.capacity}` : "",
        row.showMaterialLabour !== false && (i.materialRate || i.labourRate)
          ? `Material ${formatCurrency(num(i.materialRate))} + Labour ${formatCurrency(num(i.labourRate))}`
          : "",
        i.lineNotes ? String(i.lineNotes) : "",
      ].filter(Boolean).join(" · ");
      return `${sectionRow}<tr><td>${esc(i.itemNo || "")}</td><td>${esc(pick(i, ["description", "name"]))}${extras ? `<br><small style="color:#71717A">${esc(extras)}</small>` : ""}</td><td>${esc(pick(i, ["unit"]) || "unit")}</td><td class="r">${itemQty(i)}</td><td class="r">${esc(formatCurrency(itemRate(i)))}</td><td class="r">${esc(formatCurrency(itemAmount(i)))}</td></tr>`;
    }).join("");
    const parity = parseParityNotes(row.notes).meta;
    const win = window.open("", "_blank");
    if (!win) return toastNotify.error("Allow pop-ups to print this document.");
    win.document.write(`<!doctype html><html><head><title>${esc(docNumberOf(row, prefix))}</title>
      <style>body{font-family:Arial,sans-serif;color:#18181B;padding:32px}h1{font-size:20px;margin:0}
      table{width:100%;border-collapse:collapse;margin-top:16px}th,td{border-bottom:1px solid #E4E4E7;padding:8px;text-align:left;font-size:13px}
      .r{text-align:right}.tot{margin-left:auto;width:260px;margin-top:12px;font-size:13px}
      .tot div{display:flex;justify-content:space-between;padding:3px 0}.grand{font-weight:800;border-top:1px solid #ccc}</style></head><body>
      <h1>${esc(title)} ${esc(docNumberOf(row, prefix))}</h1>
      <p>Customer: <b>${esc(customerNameOf(row))}</b>${parity.salesman ? ` · Salesman: ${esc(parity.salesman)}` : ""}${parity.referenceNo ? ` · Reference: ${esc(parity.referenceNo)}` : ""}<br>
      Status: ${esc(statusLabel(normStatus(row)))}${pick(row, ["siteAddress"]) ? ` · Site: ${esc(pick(row, ["siteAddress"]))}` : ""}</p>
      <table><thead><tr><th>Item</th><th>Description</th><th>Unit</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead>
      <tbody>${itemRows}</tbody></table>
      <div class="tot"><div><span>Subtotal${tax > 0 ? ` (excl. ${esc(taxLabel)})` : ""}</span><span>${esc(formatCurrency(subtotal))}</span></div>
      ${discount > 0 ? `<div><span>Discount</span><span>− ${esc(formatCurrency(discount))}</span></div>` : ""}
      ${tax > 0 ? `<div><span>${esc(taxLabel)}${num(row.taxRate) > 0 ? ` (${num(row.taxRate)}%${gstModeLabel ? ` ${gstModeLabel}` : ""})` : ""}</span><span>${esc(formatCurrency(tax))}</span></div>` : ""}
      <div class="grand"><span>Grand Total</span><span>${esc(formatCurrency(totalOf(row)))}</span></div></div>
      ${terms ? `<h2 style="font-size:13px;margin:24px 0 6px">Terms &amp; Conditions</h2><p style="font-size:12px;white-space:pre-wrap;color:#3F3F46">${esc(terms)}</p>` : ""}
      ${(row.preparedBy || row.checkedBy || row.verifiedBy) ? `<p style="font-size:12px;color:#52525B;margin-top:24px">Prepared by: ${esc(row.preparedBy || "")} &nbsp;&nbsp; Checked by: ${esc(row.checkedBy || "")} &nbsp;&nbsp; Verified by: ${esc(row.verifiedBy || "")}</p>` : ""}
      <script>window.onload=function(){window.print()}</script></body></html>`);
    win.document.close();
  }

  // Excel import preview -> normal create drawer, prefilled (2026-12-27).
  function useImportedLines(data: ImportedBoq) {
    openCreate({ type: "estimate", kind: data.kind });
    setFormKind(data.kind);
    if (data.kind === "BOQ") setKindFilter("BOQ");
    if (data.customerName) setFormCustomerName(data.customerName);
    setFormGstMode(data.gstMode);
    setFormTaxRate(data.gstMode === "none" ? "" : data.taxRate || "18");
    setFormTaxLabel(data.taxLabel || boqTemplate.taxLabel || "GST");
    setFormTerms(data.terms || boqTemplate.terms || "");
    setFormItems(
      data.lines.length
        ? data.lines.map((l: Row) => ({
            ...blankItem(),
            description: String(l.description || ""),
            unit: String(l.unit || "unit"),
            qty: String(l.qty ?? 1),
            rate: l.saleRate ? String(l.saleRate) : "",
            section: String(l.section || ""),
            itemNo: String(l.itemNo || ""),
            materialRate: l.materialRate === null || l.materialRate === undefined ? "" : String(l.materialRate),
            labourRate: l.labourRate === null || l.labourRate === undefined ? "" : String(l.labourRate),
            model: String(l.model || ""),
            capacity: String(l.capacity || ""),
            taxPercent: l.taxPercent === null || l.taxPercent === undefined ? "" : String(l.taxPercent),
            lineNotes: String(l.lineNotes || ""),
          }))
        : [blankItem()]
    );
    toastNotify.success(`${data.lines.length} imported lines ready — pick the customer, review GST/terms, then create`);
  }

  function exportCsv() {
    const sets: Record<string, { rows: Row[]; prefix: string; name: string }> = {
      estimates: { rows: visibleEstimates, prefix: "EST", name: "estimates" },
      quotations: { rows: visibleEstimates, prefix: "QTN", name: "quotations" },
      invoices: { rows: visibleInvoices, prefix: "INV", name: "invoices" },
      "sale-orders": { rows: visibleSaleOrders, prefix: "SO", name: "sale-orders" },
      "delivery-challans": { rows: visibleChallans, prefix: "DC", name: "delivery-challans" },
      "payments-receipts": { rows: visiblePayments, prefix: "RCT", name: "payments" },
      overview: { rows: visibleEstimates, prefix: "EST", name: "estimates" },
    };
    const set = sets[meta.slug];
    if (!set || set.rows.length === 0) return toastNotify.error("Nothing to export in this list.");
    const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      ["Number", "Customer", "Salesman", "Reference No", "Status", "Subtotal", "Discount", "Tax", "Total", "Created"].join(","),
      ...set.rows.map((r) => {
        const parity = parseParityNotes(r.notes).meta;
        return [
          docNumberOf(r, set.prefix), customerNameOf(r), parity.salesman || r.createdByName || "",
          parity.referenceNo, statusLabel(normStatus(r)), num(r.subtotal) || "", num(r.discountAmount) || "",
          num(r.taxAmount) || "", totalOf(r), r.createdAt ? String(r.createdAt).slice(0, 10) : "",
        ].map(cell).join(",");
      }),
    ];
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${set.name}-${pktToday()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function openPayment(invoice: Row) {
    setPayInvoice(invoice);
    setPayAmount(balanceOf(invoice) > 0 ? String(Math.round(balanceOf(invoice))) : "");
    setPayMethod("cash");
    setPayReference("");
    setPayError(null);
  }

  async function submitPayment() {
    if (!payInvoice) return;
    const amount = num(payAmount);
    const balance = balanceOf(payInvoice);
    if (amount <= 0) return setPayError("Enter an amount above zero.");
    if (balance > 0 && amount > balance)
      return setPayError(`Amount exceeds the outstanding balance of ${formatCurrency(balance)}.`);
    setPayError(null);
    await runAction("record-payment", async () => {
      await post({
        action: "record_payment",
        invoiceId: payInvoice.id,
        amount,
        method: payMethod,
        reference: payReference.trim() || null,
      });
      toastNotify.success(`Receipt recorded against ${docNumberOf(payInvoice, "INV")}`);
      setPayInvoice(null);
      await loadAll(true);
    });
  }

  function openChallanDrawer(estimateId = "") {
    setChallanEstimateId(estimateId);
    setChallanNotes("");
    setChallanDate("");
    setChallanError(null);
    setChallanOpen(true);
  }

  async function submitChallan() {
    if (!challanEstimateId) return setChallanError("Pick the estimate / BOQ / quotation to deliver against.");
    setChallanError(null);
    await runAction("create-challan", async () => {
      await post({
        action: "create_challan",
        id: challanEstimateId,
        estimateId: challanEstimateId,
        ...(challanNotes.trim() ? { notes: challanNotes.trim() } : {}),
        ...(challanDate ? { deliveryDate: challanDate } : {}),
      });
      toastNotify.success("Delivery challan created");
      setChallanOpen(false);
      await loadAll(true);
    });
  }

  // -- render helpers --------------------------------------------------------
  const statusOptions = useMemo(() => {
    const rows = meta.slug === "invoices" ? invoices : estimates;
    return Array.from(new Set(rows.map(normStatus))).sort();
  }, [meta.slug, invoices, estimates]);

  const primaryAction = (() => {
    if (meta.slug === "invoices")
      return canInvoiceCreate ? { label: "New Direct Invoice", onClick: () => openCreate({ type: "direct_invoice" }) } : null;
    if (meta.slug === "sale-orders")
      // Conversion-only, but give the door (fix D, QA 07 D3): straight to
      // approved estimates where Convert -> Create Sale Order lives.
      return { label: "Convert Approved Estimate", onClick: () => { window.location.href = "/estimates/estimates"; } };
    if (meta.slug === "sales-docs")
      return { label: "Open Projects (sign WCC/MIR)", onClick: () => { window.location.href = "/projects/documents"; } };
    if (["recurring-invoices", "delivery-note-returns"].includes(meta.slug)) return null;
    if (meta.slug === "delivery-challans")
      return canChallan ? { label: "New Delivery Challan", onClick: () => openChallanDrawer() } : null;
    if (meta.slug === "payments-receipts")
      // Recording a payment starts from an invoice row; the top action takes
      // receipts.create holders straight there instead of Refresh-only (F-05).
      return canReceipt && hasPermission("invoices.view")
        ? { label: "Record Payment", onClick: () => { window.location.href = "/estimates/invoices"; } }
        : null;
    return canCreate ? { label: "New Estimate", onClick: () => openCreate({ type: "estimate", kind: "ESTIMATE" }) } : null;
  })();

  // Compact fixed-layout columns (pass2-07 P3-3): all 11 columns,
  // including Expiry/Created/Open, fit the 1440 content width without
  // internal horizontal scroll; long text truncates with title tooltip.
  const ETH = "px-2 py-2.5 text-left text-[10px] font-bold uppercase tracking-wider text-[#71717A] whitespace-nowrap overflow-hidden text-ellipsis";
  const ETD = "px-2 py-2.5 text-xs text-[#27272A] whitespace-nowrap overflow-hidden text-ellipsis";
  const estimateTable = (rows: Row[], emptyTitle: string, emptyHint: string) => (
    <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] table-fixed">
          <colgroup>
            {/* Number 13% so EST-YYYY-NNNN reads in full at 1440
                (pass3-04 P3-2: fit was achieved by truncating it). */}
            {/* Number 17% of the 760px min-width table = ~129px, so
                EST-YYYY-NNNN reads in full at 390px too (pass5-07 P3:
                13% = 99px truncated every row on mobile). */}
            <col style={{ width: "17%" }} />
            <col style={{ width: "6%" }} />
            <col style={{ width: "12%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "9%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "9%" }} />
            <col style={{ width: "10%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "8%" }} />
            <col style={{ width: "5%" }} />
          </colgroup>
          <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
            <tr>
              <th className={ETH}>Number</th>
              <th className={ETH}>Kind</th>
              <th className={ETH}>Customer</th>
              <th className={ETH}>Sales Man</th>
              <th className={ETH}>Reference No</th>
              <th className={ETH}>Site</th>
              <th className={ETH}>Status</th>
              <th className={cn(ETH, "text-right")}>Total</th>
              <th className={ETH}>Expiry</th>
              <th className={ETH}>Created</th>
              <th className={cn(ETH, "text-right")}>Open</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F4F4F5]">
            {rows.map((row) => {
              const kind = normKind(row);
              const status = normStatus(row);
              return (
                <tr
                  key={row.id}
                  onClick={() => openDetail(row)}
                  className={cn(
                    "hover:bg-emerald-50/40 cursor-pointer transition",
                    highlightId === row.id && "bg-emerald-50 ring-1 ring-inset ring-[#0D7A5F]/40"
                  )}
                >
                  <td className={cn(ETD, "px-1.5 font-bold text-[#0D7A5F] tabular-nums tracking-tight text-[11px] sm:text-xs")} title={docNumberOf(row, kind === "QUOTATION" ? "QTN" : "EST")}>{docNumberOf(row, kind === "QUOTATION" ? "QTN" : "EST")}</td>
                  <td className={ETD}><Pill tone={KIND_TONE[kind]}>{KIND_LABEL[kind]}</Pill></td>
                  <td className={cn(ETD, "font-semibold")} title={customerNameOf(row)}>{customerNameOf(row)}</td>
                  <td className={cn(ETD, "text-[#52525B]")} title={parseParityNotes(row.notes).meta.salesman || String(row.salesman || row.createdByName || "—")}>
                    {parseParityNotes(row.notes).meta.salesman || String(row.salesman || row.createdByName || "—")}
                  </td>
                  <td className={cn(ETD, "text-[#52525B]")} title={parseParityNotes(row.notes).meta.referenceNo || String(row.referenceNo || "—")}>
                    {parseParityNotes(row.notes).meta.referenceNo || String(row.referenceNo || "—")}
                  </td>
                  <td className={cn(ETD, "text-[#71717A]")} title={String(pick(row, ["siteAddress", "address"]) || "—")}>
                    {String(pick(row, ["siteAddress", "address"]) || "—")}
                  </td>
                  <td className={ETD}><Pill tone={statusTone(status)}>{statusLabel(status)}</Pill></td>
                  <td className={cn(ETD, "text-right font-bold tabular-nums")}>{formatCurrency(totalOf(row))}</td>
                  <td className={cn(ETD, "text-[#71717A]")}>{formatDate(pick(row, ["validUntil", "validityDate", "expiryDate"]))}</td>
                  <td className={cn(ETD, "text-[#71717A]")}>{formatDate(pick(row, ["createdAt", "date"]))}</td>
                  <td className={cn(ETD, "text-right")}>
                    <ChevronRight className="w-4 h-4 inline text-[#A1A1AA]" />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && !loading && (
        <EmptyState
          icon={Calculator}
          title={emptyTitle}
          hint={emptyHint}
          action={
            primaryAction ? (
              <div className="flex items-center gap-2">
                {meta.slug === "estimates" && canCreate && (
                  <button type="button" onClick={() => openCreate({ type: "estimate", kind: "BOQ" })} className={PRIMARY_BTN}>
                    <Layers className="w-3.5 h-3.5" /> Create BOQ
                  </button>
                )}
                <button type="button" onClick={primaryAction.onClick} className={meta.slug === "estimates" ? GHOST_BTN : PRIMARY_BTN}>
                  <Plus className="w-3.5 h-3.5" /> {primaryAction.label}
                </button>
              </div>
            ) : undefined
          }
        />
      )}
    </div>
  );

  const filterBar = (extra?: React.ReactNode) => (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" onClick={exportCsv} className={GHOST_BTN} title="Export the visible list as CSV">
        <Download className="w-3.5 h-3.5" /> Export CSV
      </button>
      <div className="relative flex-1 min-w-[220px] max-w-sm">
        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#A1A1AA]" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search number, customer, salesman, reference, site…"
          className={cn(INPUT_CLS, "pl-8")}
        />
      </div>
      {extra}
      {["estimates", "invoices", "sale-orders", "delivery-challans"].includes(meta.slug) && (
        <div className="flex items-center gap-1.5" aria-label="Show mine or all">
          {(["all", "mine"] as const).map((v) => (
            <button key={v} type="button" onClick={() => setScope(v)} className={chip(scope === v)}>
              {v === "all" ? "All" : "Mine"}
            </button>
          ))}
        </div>
      )}
      {(meta.slug === "estimates" || meta.slug === "invoices") && (
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className={cn(INPUT_CLS, "w-auto")}
          aria-label="Filter by status"
        >
          <option value="ALL">All statuses</option>
          {statusOptions.map((s) => (
            <option key={s} value={s}>{statusLabel(s)}</option>
          ))}
        </select>
      )}
    </div>
  );

  const chip = (active: boolean) =>
    cn(
      "h-8 px-3 rounded-full text-[11px] font-bold border transition",
      active
        ? "bg-[#0D7A5F] text-white border-[#0D7A5F]"
        : "bg-white text-[#52525B] border-[#E4E4E7] hover:border-[#0D7A5F]/50 hover:text-[#0D7A5F]"
    );

  // -- page ------------------------------------------------------------------
  return (
    <div className="space-y-4">
      <PageHeader
        breadcrumbs={[
          { label: "Commercial Operations" },
          { label: "Estimates & Quotations", href: "/estimates" },
          ...(meta.slug === "overview" ? [] : [{ label: meta.label }]),
        ]}
        title={meta.slug === "overview" ? "Estimates & Quotations" : meta.label}
        subtitle={meta.subtitle}
        badge={
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
            <Calculator className="w-3.5 h-3.5 text-[#0D7A5F]" />
            Estimate → Project / Job → Challan → Invoice → Receipt
          </span>
        }
        actions={
          <div className="flex items-center gap-2.5">
            <button type="button" onClick={() => loadAll(true)} disabled={refreshing} className={GHOST_BTN} title="Refresh">
              <RefreshCw className={cn("w-3.5 h-3.5", refreshing && "animate-spin")} /> Refresh
            </button>
            {canView && (meta.slug === "overview" || meta.slug === "estimates") && (
              <BoqExcelTools
                canCreate={canCreate}
                canSettings={hasPermission("settings.accounting") || canApprove}
                onUseLines={useImportedLines}
                onTemplateSaved={setBoqTemplate}
              />
            )}
            {canView && canCreate && (meta.slug === "overview" || meta.slug === "estimates") && (
              <button type="button" onClick={() => openCreate({ type: "estimate", kind: "BOQ" })} className={PRIMARY_BTN} title="Create a new Bill of Quantities (BOQ)">
                <Layers className="w-3.5 h-3.5" /> Create BOQ
              </button>
            )}
            {canView && primaryAction && (
              <button type="button" onClick={primaryAction.onClick} className={meta.slug === "overview" || meta.slug === "estimates" ? GHOST_BTN : PRIMARY_BTN}>
                <Plus className="w-3.5 h-3.5" /> {primaryAction.label}
              </button>
            )}
          </div>
        }
      />

      {!canView ? (
        <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs">
          <EmptyState
            icon={ShieldAlert}
            title="No access to this section"
            hint={`Your role does not hold the ${meta.perm.split("|").join(" / ")} permission. Ask an admin to grant it in Settings → Roles.`}
          />
        </div>
      ) : (
        <>
          {!primaryAction && meta.slug !== "overview" && (
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              {meta.slug === "sales-docs"
                ? "WCC/MIR documents are created and signed in Projects (Documents / Completion & Audit) — this section is the read-only register so the final-bill gate cannot be bypassed from Sales."
                : meta.slug === "recurring-invoices"
                ? "Recurring templates are created with the form below — pick a customer, amount and frequency, then Create Template."
                : meta.slug === "delivery-note-returns"
                ? "Delivery note returns are recorded with the form below against a delivered challan."
                : meta.slug === "sale-orders"
                ? "Sale orders are created by converting an approved estimate or quotation — open one and use Convert → Create Sale Order."
                : meta.slug === "delivery-challans" && hasPermission("challans.create") && !canChallan
                ? "You hold challans.create, but raising a challan also needs estimates.create or invoices.create (the challan is raised against an estimate/invoice document). Ask an admin to grant one of those in Settings → Roles."
                : meta.slug === "invoices"
                  ? "Your role can view invoices but not create them — that needs the invoices.create permission."
                  : meta.slug === "payments-receipts"
                    ? canReceipt
                      ? "You hold receipts.create, but recording a payment starts from an invoice row and your role cannot view invoices — that also needs the invoices.view permission."
                      : "Your role can view receipts but not record payments — that needs the receipts.create permission."
                    : meta.slug === "delivery-challans"
                      ? "Your role can view delivery challans but not raise them — that needs challans.create (or estimates.convert) plus estimates.create or invoices.create."
                      : "Your role can view but not create here — that needs the estimates.create permission."}
            </p>
          )}
          {loadErrors.length > 0 && (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Some data could not be loaded</p>
                <p className="mt-0.5">{loadErrors.join(" · ")}</p>
              </div>
              <button type="button" onClick={() => loadAll(true)} className="ml-auto font-bold underline shrink-0">
                Retry
              </button>
            </div>
          )}

          {meta.slug === "recurring-invoices" ? (
            <RecurringInvoicesPanel />
          ) : meta.slug === "delivery-note-returns" ? (
            <DeliveryNoteReturnsPanel />
          ) : meta.slug === "sales-docs" ? (
            <SalesDocsPanel />
          ) : loading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-28 rounded-2xl bg-white border border-[#E4E4E7] animate-pulse" />
              ))}
              <div className="sm:col-span-2 xl:col-span-4 h-64 rounded-2xl bg-white border border-[#E4E4E7] animate-pulse" />
            </div>
          ) : meta.slug === "overview" ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                {[
                  {
                    label: "Open estimates & quotations",
                    value: formatCurrency(kpis.openValue),
                    sub: `${kpis.openCount} open · ${kpis.quotationCount} quotations`,
                    icon: Calculator,
                    href: "/estimates/estimates",
                  },
                  {
                    label: "Invoices outstanding",
                    value: formatCurrency(kpis.outstanding),
                    sub: `${kpis.outstandingCount} invoice${kpis.outstandingCount === 1 ? "" : "s"} with a balance`,
                    icon: Receipt,
                    href: "/estimates/invoices",
                  },
                  {
                    label: "Receipts collected",
                    value: formatCurrency(kpis.collected),
                    sub: `${kpis.receiptCount} receipt${kpis.receiptCount === 1 ? "" : "s"} recorded`,
                    icon: Wallet,
                    href: "/estimates/payments-receipts",
                  },
                  {
                    label: "Challans awaiting invoice",
                    value: String(kpis.pendingChallans),
                    sub: "Delivered, not yet billed",
                    icon: Truck,
                    href: "/estimates/delivery-challans",
                  },
                ].map((card) => (
                  <Link
                    key={card.label}
                    href={card.href}
                    className="group bg-white border border-[#E4E4E7] rounded-2xl p-4 shadow-xs hover:border-[#0D7A5F]/50 hover:shadow-sm transition"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">{card.label}</span>
                      <span className="w-8 h-8 rounded-xl bg-emerald-50 border border-emerald-100 flex items-center justify-center">
                        <card.icon className="w-4 h-4 text-[#0D7A5F]" />
                      </span>
                    </div>
                    <p className="mt-2 text-xl font-extrabold tracking-tight text-[#18181B] tabular-nums">{card.value}</p>
                    <p className="mt-0.5 text-[11px] text-[#71717A] flex items-center gap-1">
                      {card.sub}
                      <ArrowUpRight className="w-3 h-3 opacity-0 group-hover:opacity-100 text-[#0D7A5F] transition" />
                    </p>
                  </Link>
                ))}
              </div>

              <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs px-4 py-3.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-2 text-[11px] font-bold text-[#52525B]">
                  {[
                    { label: "Estimate / BOQ / Quotation", href: "/estimates/estimates", icon: FileText },
                    { label: "Approve", href: "/estimates/estimates", icon: CheckCircle2 },
                    { label: "Sale Order", href: "/estimates/sale-orders", icon: PackageCheck },
                    { label: "Project or Job", href: "/projects", icon: FolderKanban },
                    { label: "Delivery Challan", href: "/estimates/delivery-challans", icon: Truck },
                    { label: "Invoice (one series)", href: "/estimates/invoices", icon: Receipt },
                    { label: "Payment Receipt", href: "/estimates/payments-receipts", icon: Wallet },
                  ].map((step, i, arr) => (
                    <React.Fragment key={step.label}>
                      <Link href={step.href} className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#FAFAFA] border border-[#E4E4E7] hover:border-[#0D7A5F]/50 hover:text-[#0D7A5F] transition">
                        <step.icon className="w-3.5 h-3.5 text-[#0D7A5F]" /> {step.label}
                      </Link>
                      {i < arr.length - 1 && <ArrowRight className="w-3.5 h-3.5 text-[#A1A1AA]" />}
                    </React.Fragment>
                  ))}
                  <span className="ml-auto flex gap-2">
                    {canCreate && (
                      <button type="button" onClick={() => openCreate({ type: "estimate", kind: "BOQ" })} className={GHOST_BTN}>
                        <Plus className="w-3.5 h-3.5" /> BOQ
                      </button>
                    )}
                    {canCreate && (
                      <button type="button" onClick={() => openCreate({ type: "estimate", kind: "QUOTATION" })} className={GHOST_BTN}>
                        <Plus className="w-3.5 h-3.5" /> Quotation
                      </button>
                    )}
                    {canInvoiceCreate && (
                      <button type="button" onClick={() => openCreate({ type: "direct_invoice" })} className={GHOST_BTN}>
                        <Plus className="w-3.5 h-3.5" /> Direct Invoice
                      </button>
                    )}
                  </span>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <h2 className="text-xs font-extrabold uppercase tracking-widest text-[#52525B]">Recent estimates, BOQs & quotations</h2>
                  <Link href="/estimates/estimates" className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1">
                    View all <ArrowRight className="w-3 h-3" />
                  </Link>
                </div>
                {estimateTable(
                  estimates.slice(0, 8),
                  "No estimates yet",
                  canCreate
                    ? "Create your first estimate, BOQ or quotation — it can convert to a project, job, challan or invoice without re-typing."
                    : "No estimates, BOQs or quotations exist yet. Creating one needs the estimates.create permission."
                )}
              </div>
            </>
          ) : meta.slug === "estimates" ? (
            <>
              {filterBar(
                meta.slug === "estimates" ? (
                  <div className="flex items-center gap-1.5">
                    {(["ALL", "ESTIMATE", "QUOTATION", "BOQ"] as const).map((k) => (
                      <button key={k} type="button" onClick={() => setKindFilter(k)} className={chip(kindFilter === k)}>
                        {k === "ALL" ? "All kinds" : KIND_LABEL[k]}
                      </button>
                    ))}
                  </div>
                ) : undefined
              )}
              {estimateTable(
                visibleEstimates,
                "No estimates, quotations or BOQs found",
                search || statusFilter !== "ALL"
                  ? "Nothing matches the current search / filters."
                  : primaryAction
                    ? "Create one with the button above — line items carry through every conversion."
                    : "Your role can view but not create here — that needs the estimates.create permission."
              )}
            </>
          ) : meta.slug === "sale-orders" ? (
            <>
              {filterBar()}
              <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[860px]">
                    <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                      <tr>
                        <th className={TH_CLS}>Sale Order</th>
                        <th className={TH_CLS}>Customer</th>
                        <th className={TH_CLS}>Status</th>
                        <th className={cn(TH_CLS, "text-right")}>Total</th>
                        <th className={TH_CLS}>Invoiced / Delivered</th>
                        <th className={TH_CLS}>Created</th>
                        <th className={cn(TH_CLS, "text-right")}>Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F4F4F5]">
                      {visibleSaleOrders.map((row) => {
                        const status = normStatus(row);
                        const invoicedValue = itemsOf(row).reduce((sum, i) => sum + num(i.qtyInvoiced) * itemRate(i), 0);
                        const deliveredLines = itemsOf(row).filter((i) => num(i.qtyDelivered) > 0).length;
                        return (
                          <tr key={row.id} onClick={() => openSaleOrder(row)} className="hover:bg-emerald-50/40 cursor-pointer transition">
                            <td className={cn(TD_CLS, "font-bold text-[#0D7A5F]")}>{docNumberOf(row, "SO")}</td>
                            <td className={cn(TD_CLS, "font-semibold")}>{customerNameOf(row)}</td>
                            <td className={TD_CLS}><Pill tone={statusTone(status)}>{statusLabel(status)}</Pill></td>
                            <td className={cn(TD_CLS, "text-right font-bold tabular-nums")}>{formatCurrency(totalOf(row))}</td>
                            <td className={cn(TD_CLS, "text-[#71717A]")}>{formatCurrency(invoicedValue)} invoiced · {deliveredLines}/{itemsOf(row).length} lines delivered</td>
                            <td className={cn(TD_CLS, "text-[#71717A]")}>{formatDate(pick(row, ["createdAt", "date"]))}</td>
                            <td className={cn(TD_CLS, "px-2 text-right")}><ChevronRight className="w-4 h-4 inline text-[#A1A1AA]" /></td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {visibleSaleOrders.length === 0 && (
                  <EmptyState
                    icon={PackageCheck}
                    title="No sale orders found"
                    hint={search || scope === "mine" ? "Nothing matches the current search / Mine filter." : "Approve an estimate or quotation, then Convert → Create Sale Order. Deliver and invoice from the sale order in parts."}
                  />
                )}
              </div>
            </>
          ) : meta.slug === "delivery-challans" ? (
            <>
              {filterBar()}
              <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[780px]">
                    <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                      <tr>
                        <th className={TH_CLS}>Challan</th>
                        <th className={TH_CLS}>Customer</th>
                        <th className={TH_CLS}>Against</th>
                        <th className={TH_CLS}>Status</th>
                        <th className={cn(TH_CLS, "text-right")}>Value</th>
                        <th className={TH_CLS}>Delivery Date</th>
                        <th className={cn(TH_CLS, "text-right")}>Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F4F4F5]">
                      {visibleChallans.map((row) => {
                        const status = normStatus(row);
                        const fromInvoice = Boolean(pick(row, ["sourceInvoiceId"]));
                        const invoiced = Boolean(pick(row, ["invoiceId"])) || status === "INVOICED";
                        const estimateId = pick(row, ["estimateId", "quotationId"]);
                        return (
                          <tr key={row.id} className={cn("hover:bg-emerald-50/40 transition", highlightId === row.id && "bg-emerald-50 ring-1 ring-inset ring-[#0D7A5F]/40")}>
                            <td className={cn(TD_CLS, "font-bold text-[#0D7A5F]")}>
                              {docNumberOf(row, "DC")}
                              <button type="button" aria-label={`Print ${docNumberOf(row, "DC")}`} title="Print delivery challan" onClick={() => printDocument(row, "Delivery Challan", "DC")} className="ml-2 p-1 rounded-md text-[#71717A] hover:text-[#0D7A5F] hover:bg-emerald-50 transition align-middle">
                                <Printer className="w-3.5 h-3.5" />
                              </button>
                            </td>
                            <td className={cn(TD_CLS, "font-semibold")}>{customerNameOf(row)}</td>
                            <td className={TD_CLS}>
                              {fromInvoice ? (
                                <span className="text-[11px] font-semibold text-teal-800">
                                  Invoice {String(row.sourceInvoice?.invoiceNumber || "")} · stock already deducted
                                </span>
                              ) : estimateId ? (
                                <button
                                  type="button"
                                  onClick={() => openDetail({ id: estimateId })}
                                  className="font-semibold text-[#0D7A5F] hover:underline"
                                >
                                  {String(pick(row, ["estimateNumber", "sourceNumber"]) || "View estimate")}
                                </button>
                              ) : (
                                <span className="text-[#71717A]">—</span>
                              )}
                            </td>
                            <td className={TD_CLS}><Pill tone={statusTone(status)}>{statusLabel(status)}</Pill></td>
                            <td className={cn(TD_CLS, "text-right font-bold tabular-nums")}>{formatCurrency(totalOf(row))}</td>
                            <td className={cn(TD_CLS, "text-[#71717A]")}>{formatDate(pick(row, ["deliveryDate", "createdAt", "date"]))}</td>
                            <td className={cn(TD_CLS, "text-right")}>
                              {fromInvoice ? (
                                <span className="text-[11px] font-bold text-teal-700">Delivered against invoice</span>
                              ) : invoiced ? (
                                <Link
                                  href={`/estimates/invoices${pick(row, ["invoiceId"]) ? `?invoice=${encodeURIComponent(pick(row, ["invoiceId"]))}` : ""}`}
                                  className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                                >
                                  <Receipt className="w-3.5 h-3.5" /> View invoice
                                </Link>
                              ) : canInvoiceCreate ? (
                                <button
                                  type="button"
                                  disabled={busy === `challan-invoice-${row.id}`}
                                  onClick={() => challanToInvoice(row)}
                                  className="h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-[11px] font-bold inline-flex items-center gap-1.5 transition disabled:opacity-50"
                                >
                                  <Receipt className="w-3.5 h-3.5" /> Create Invoice
                                </button>
                              ) : (
                                <span className="text-[#A1A1AA]">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {visibleChallans.length === 0 && (
                  <EmptyState
                    icon={Truck}
                    title="No delivery challans found"
                    hint={search ? "Nothing matches the current search." : canChallan ? "Raise a challan from an approved estimate, BOQ or quotation, then invoice from the challan." : hasPermission("challans.create") ? "You hold challans.create, but raising a challan also needs estimates.create or invoices.create." : "Your role can view challans but not raise them — that needs challans.create (or estimates.convert) plus estimates.create or invoices.create."}
                    action={
                      canChallan ? (
                        <button type="button" onClick={() => openChallanDrawer()} className={PRIMARY_BTN}>
                          <Plus className="w-3.5 h-3.5" /> New Delivery Challan
                        </button>
                      ) : undefined
                    }
                  />
                )}
              </div>
            </>
          ) : meta.slug === "invoices" ? (
            <>
              {filterBar(
                <div className="flex flex-wrap items-center gap-1.5">
                  {(["ALL", "direct", "project", "job", "estimate", "challan", "sale_order"] as const).map((s) => (
                    <button key={s} type="button" onClick={() => setSourceFilter(s)} className={chip(sourceFilter === s)}>
                      {s === "ALL" ? "All sources" : SOURCE_META[s].label}
                    </button>
                  ))}
                </div>
              )}
              <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                  {/* Fixed layout (pass3-05 D9): Action gets 30% so
                      Record Payment/Challan/Return/kebab fit inside
                      the 1440 content width instead of clipping at
                      the right edge behind internal scroll. */}
                  <table className="w-full min-w-[820px] table-fixed">
                    <colgroup>
                      <col style={{ width: "10%" }} />
                      <col style={{ width: "10%" }} />
                      <col style={{ width: "11%" }} />
                      <col style={{ width: "8%" }} />
                      <col style={{ width: "8%" }} />
                      <col style={{ width: "8%" }} />
                      <col style={{ width: "8%" }} />
                      <col style={{ width: "7%" }} />
                      <col style={{ width: "30%" }} />
                    </colgroup>
                    <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                      <tr>
                        <th className={cn(TH_CLS, "px-2")}>Invoice</th>
                        <th className={cn(TH_CLS, "px-2")}>Source</th>
                        <th className={cn(TH_CLS, "px-2")}>Customer</th>
                        <th className={cn(TH_CLS, "px-2")}>Status</th>
                        <th className={cn(TH_CLS, "px-2 text-right")}>Total</th>
                        <th className={cn(TH_CLS, "px-2 text-right")}>Paid</th>
                        <th className={cn(TH_CLS, "px-2 text-right")}>Balance</th>
                        <th className={cn(TH_CLS, "px-2")}>Date</th>
                        <th className={cn(TH_CLS, "px-2 text-right")}>Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F4F4F5]">
                      {visibleInvoices.map((row) => {
                        const source = sourceOf(row);
                        const status = normStatus(row);
                        const balance = balanceOf(row);
                        const estimateId = pick(row, ["estimateId", "quotationId"]);
                        const projectId = pick(row, ["projectId"]);
                        const jobId = pick(row, ["jobId"]);
                        return (
                          <tr key={row.id} className={cn("hover:bg-emerald-50/40 transition", highlightId === row.id && "bg-emerald-50 ring-1 ring-inset ring-[#0D7A5F]/40")}>
                            <td className={cn(TD_CLS, "px-2 font-bold text-[#0D7A5F] tabular-nums tracking-tight whitespace-nowrap overflow-hidden text-ellipsis")} title={docNumberOf(row, "INV")}>{docNumberOf(row, "INV")}</td>
                            <td className={cn(TD_CLS, "px-2 overflow-hidden text-ellipsis")}>
                              <Pill tone={SOURCE_META[source].tone}>{SOURCE_META[source].label}</Pill>
                              {source === "estimate" && estimateId && (
                                <button type="button" onClick={() => openDetail({ id: estimateId })} className="ml-2 text-[11px] font-bold text-[#0D7A5F] hover:underline">
                                  {String(pick(row, ["estimateNumber", "sourceNumber"]) || "View")}
                                </button>
                              )}
                              {source === "project" && projectId && (
                                <Link href={`/projects?project=${encodeURIComponent(projectId)}`} className="ml-2 text-[11px] font-bold text-[#0D7A5F] hover:underline">
                                  {String(pick(row, ["projectNumber", "sourceNumber"]) || "View")}
                                </Link>
                              )}
                              {source === "job" && jobId && (
                                <Link href={`/jobs/${encodeURIComponent(jobId)}`} className="ml-2 text-[11px] font-bold text-[#0D7A5F] hover:underline">
                                  {String(pick(row, ["jobNumber", "sourceNumber"]) || "View")}
                                </Link>
                              )}
                            </td>
                            <td className={cn(TD_CLS, "px-2 font-semibold overflow-hidden text-ellipsis")}>{customerNameOf(row)}</td>
                            <td className={cn(TD_CLS, "px-2 overflow-hidden text-ellipsis")}><Pill tone={statusTone(status)}>{statusLabel(status)}</Pill></td>
                            <td className={cn(TD_CLS, "px-2 text-right font-bold tabular-nums overflow-hidden text-ellipsis")}>{formatCurrency(totalOf(row))}</td>
                            <td className={cn(TD_CLS, "px-2 text-right tabular-nums text-emerald-700 overflow-hidden text-ellipsis")}>{formatCurrency(paidOf(row))}</td>
                            <td className={cn(TD_CLS, "px-2 text-right font-bold tabular-nums overflow-hidden text-ellipsis", balance > 0 ? "text-amber-700" : "text-[#A1A1AA]")}>
                              {formatCurrency(balance)}
                            </td>
                            <td className={cn(TD_CLS, "px-2 text-[#71717A] overflow-hidden text-ellipsis")}>{formatDate(pick(row, ["createdAt", "invoiceDate", "date"]))}</td>
                            <td className={cn(TD_CLS, "text-right")}>
                              <span className="inline-flex flex-wrap justify-end gap-1.5">
                                {canReceipt && balance > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => openPayment(row)}
                                    className="h-8 px-2 rounded-lg bg-[#0D7A5F] whitespace-nowrap hover:bg-[#0A624C] text-white text-[11px] font-bold inline-flex items-center gap-1.5 transition"
                                  >
                                    <Wallet className="w-3.5 h-3.5" /> Record Payment
                                  </button>
                                )}
                                {balance <= 0 && status !== "CANCELLED" && (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700">
                                    <CheckCircle2 className="w-3.5 h-3.5" /> Settled
                                  </span>
                                )}
                                {canChallan && status !== "CANCELLED" && itemsOf(row).length > 0 && (
                                  <button
                                    type="button"
                                    disabled={busy === `invoice-challan-${row.id}`}
                                    onClick={() => invoiceToChallan(row)}
                                    title="Delivery challan from this invoice — stock already deducted on the invoice, never deducted again"
                                    className="h-8 px-2 rounded-lg border whitespace-nowrap border-[#E4E4E7] bg-white hover:bg-[#F4F4F5] text-[11px] font-bold text-[#52525B] inline-flex items-center gap-1 transition disabled:opacity-50"
                                  >
                                    <Truck className="w-3.5 h-3.5" /> Challan
                                  </button>
                                )}
                                {(canInvoiceCreate || hasPermission("accounts.post_entries")) && status !== "CANCELLED" && row.customerId && (
                                  <button
                                    type="button"
                                    onClick={() => openReturn(row)}
                                    title="Return / credit note against this invoice"
                                    className="h-8 px-2 rounded-lg border whitespace-nowrap border-[#E4E4E7] bg-white hover:bg-rose-50 text-[11px] font-bold text-[#52525B] inline-flex items-center gap-1 transition"
                                  >
                                    <Ban className="w-3.5 h-3.5" /> Return
                                  </button>
                                )}
                                <InvoiceActionsMenu
                                  invoice={row}
                                  canDuplicate={canInvoiceCreate}
                                  canConvertToReturn={canInvoiceCreate || canPostEntries}
                                  canAddExpense={canPostEntries}
                                  onDuplicate={duplicateInvoice}
                                  onConvertToReturn={openReturn}
                                  onChanged={() => loadAll(true)}
                                />
                              </span>
                              {Array.isArray(row.salesReturns) && row.salesReturns.length > 0 && (
                                <span className="block mt-1 text-[10px] font-semibold text-rose-700">
                                  {row.salesReturns.map((r: Row) => r.returnNumber).join(", ")} returned
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {visibleInvoices.length === 0 && (
                  <EmptyState
                    icon={Receipt}
                    title="No invoices found"
                    hint={search || sourceFilter !== "ALL" || statusFilter !== "ALL" ? "Nothing matches the current search / filters." : canInvoiceCreate ? "Invoices from direct sales, projects, jobs, estimates and challans all land here in one series." : "Invoices from direct sales, projects, jobs, estimates and challans all land here in one series. Creating a direct invoice needs the invoices.create permission."}
                    action={
                      canInvoiceCreate ? (
                        <button type="button" onClick={() => openCreate({ type: "direct_invoice" })} className={PRIMARY_BTN}>
                          <Plus className="w-3.5 h-3.5" /> New Direct Invoice
                        </button>
                      ) : undefined
                    }
                  />
                )}
              </div>
            </>
          ) : (
            <>
              {filterBar()}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-white border border-[#E4E4E7] rounded-2xl p-4 shadow-xs">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Total collected</p>
                  <p className="mt-1.5 text-xl font-extrabold text-[#18181B] tabular-nums">{formatCurrency(kpis.collected)}</p>
                </div>
                <div className="bg-white border border-[#E4E4E7] rounded-2xl p-4 shadow-xs">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Receipts</p>
                  <p className="mt-1.5 text-xl font-extrabold text-[#18181B] tabular-nums">{kpis.receiptCount}</p>
                </div>
                <div className="bg-white border border-[#E4E4E7] rounded-2xl p-4 shadow-xs">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Still outstanding</p>
                  <p className="mt-1.5 text-xl font-extrabold text-amber-700 tabular-nums">{formatCurrency(kpis.outstanding)}</p>
                </div>
              </div>
              <div className="bg-white border border-[#E4E4E7] rounded-2xl shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[820px]">
                    <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                      <tr>
                        <th className={TH_CLS}>Receipt</th>
                        <th className={TH_CLS}>Invoice</th>
                        <th className={TH_CLS}>Customer</th>
                        <th className={TH_CLS}>Method</th>
                        <th className={TH_CLS}>Reference</th>
                        <th className={cn(TH_CLS, "text-right")}>Amount</th>
                        <th className={TH_CLS}>Date</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#F4F4F5]">
                      {visiblePayments.map((row) => (
                        <tr key={row.id} className="hover:bg-emerald-50/40 transition">
                          <td className={cn(TD_CLS, "font-bold text-[#0D7A5F]")}>{docNumberOf(row, "RCT")}</td>
                          <td className={TD_CLS}>
                            {(() => {
                              const allocInvoice = row.allocations?.[0]?.invoice;
                              const invId = pick(row, ["invoiceId"]) || allocInvoice?.id;
                              const invNumber = pick(row, ["invoiceNumber"]) || allocInvoice?.invoiceNumber;
                              return invId ? (
                                <Link href={`/estimates/invoices?invoice=${encodeURIComponent(invId)}`} className="font-semibold text-[#0D7A5F] hover:underline">
                                  {String(invNumber || "View invoice")}
                                </Link>
                              ) : (
                                String(invNumber || "—")
                              );
                            })()}
                          </td>
                          <td className={cn(TD_CLS, "font-semibold")}>{customerNameOf(row)}</td>
                          <td className={TD_CLS}><Pill tone="bg-zinc-100 text-zinc-700 border-zinc-200">{statusLabel(String(pick(row, ["method", "paymentMethod"]) || "cash").toUpperCase())}</Pill></td>
                          <td className={cn(TD_CLS, "text-[#71717A]")}>{String(pick(row, ["reference", "refNumber", "transactionRef"]) || "—")}</td>
                          <td className={cn(TD_CLS, "text-right font-bold tabular-nums text-emerald-700")}>
                            {formatCurrency(num(pick(row, ["amount", "total"])))}
                          </td>
                          <td className={cn(TD_CLS, "text-[#71717A]")}>{formatDate(pick(row, ["receivedAt", "createdAt", "paidAt", "paymentDate", "date"]))}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {visiblePayments.length === 0 && (
                  <EmptyState
                    icon={Wallet}
                    title="No receipts yet"
                    hint={
                      search
                        ? "Nothing matches the current search."
                        : canReceipt
                          ? "Record a payment against any invoice and its receipt appears here."
                          : "Receipts appear here once a payment is recorded against an invoice. Recording one needs the receipts.create permission."
                    }
                    action={
                      canReceipt && hasPermission("invoices.view") ? (
                        <Link href="/estimates/invoices" className={PRIMARY_BTN}>
                          <Receipt className="w-3.5 h-3.5" /> Record Payment
                        </Link>
                      ) : undefined
                    }
                  />
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ------------------------------------------------ Detail drawer */}
      <SideDrawer
        isOpen={Boolean(detail)}
        onClose={() => setDetail(null)}
        width="max-w-2xl"
        title={
          detail ? (
            <span className="flex items-center gap-2">
              <span className="text-sm font-bold text-[#1A1D1F]">
                {docNumberOf(detail, normKind(detail) === "QUOTATION" ? "QTN" : "EST")}
              </span>
              <Pill tone={KIND_TONE[normKind(detail)]}>{KIND_LABEL[normKind(detail)]}</Pill>
              <Pill tone={statusTone(normStatus(detail))}>{statusLabel(normStatus(detail))}</Pill>
              {detailLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#A1A1AA]" />}
            </span>
          ) : (
            ""
          )
        }
        subtitle={detail ? customerNameOf(detail) : ""}
      >
        {detail &&
          (() => {
            const status = normStatus(detail);
            const items = itemsOf(detail);
            const subtotal =
              num(pick(detail, ["subtotalExclTax", "displaySubtotal"])) ||
              num(pick(detail, ["subtotal", "subTotal"])) ||
              items.reduce((s, i) => s + itemAmount(i), 0);
            const tax = num(pick(detail, ["taxAmount", "tax", "gstAmount"]));
            const discount = num(pick(detail, ["discountAmount", "discount"]));
            const projectId = pick(detail, ["convertedProjectId", "projectId"]) || detail.projects?.[0]?.id;
            const jobId = pick(detail, ["convertedJobId", "jobId"]) || detail.jobs?.[0]?.id;
            const invoiceId = pick(detail, ["convertedInvoiceId", "invoiceId"]) || detail.invoices?.[0]?.id;
            const challanId = pick(detail, ["challanId", "deliveryChallanId"]) || detail.challans?.[0]?.id;
            const terminal = ["REJECTED", "CANCELLED", "CANCELED"].includes(status);
            const saleOrderId = detail.saleOrders?.[0]?.id;
            const partialItems = (counter: string) => selectedLines(detail, lineQty, counter);
            const convertButtons: {
              action: string;
              label: string;
              icon: any;
              allowed: boolean;
              existing?: { label: string; href: string };
              extra?: Row;
              keepCreate?: boolean;
            }[] = [
              {
                action: "convert_sale_order",
                label: "Create Sale Order",
                icon: PackageCheck,
                allowed: canConvert,
                existing: saleOrderId
                  ? { label: "Open Sale Orders", href: "/estimates/sale-orders" }
                  : undefined,
              },
              {
                action: "convert_project",
                label: "Create Project",
                icon: FolderKanban,
                allowed: canConvert,
                existing: projectId
                  ? { label: "Open Project", href: `/projects?project=${encodeURIComponent(projectId)}` }
                  : undefined,
              },
              {
                action: "convert_job",
                label: "Create Job",
                icon: Briefcase,
                allowed: canConvert,
                existing: jobId ? { label: "Open Job", href: `/jobs/${encodeURIComponent(jobId)}` } : undefined,
              },
              {
                action: "convert_invoice",
                label: "Create Invoice (selected qty)",
                icon: Receipt,
                allowed: canInvoice,
                keepCreate: true,
                extra: { items: partialItems("qtyInvoiced") },
                existing: invoiceId
                  ? { label: "View Invoice", href: `/estimates/invoices?invoice=${encodeURIComponent(invoiceId)}` }
                  : undefined,
              },
              {
                action: "create_challan",
                label: "Create Delivery Challan (selected qty)",
                icon: Truck,
                allowed: canChallan,
                keepCreate: true,
                extra: { items: selectedLines(detail, lineQty, "qtyDelivered") },
                existing: challanId
                  ? { label: "View Challan", href: `/estimates/delivery-challans?challan=${encodeURIComponent(challanId)}` }
                  : undefined,
              },
            ];
            return (
              <div className="space-y-5">
                <div className="grid grid-cols-2 gap-3 text-xs">
                  <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Customer</p>
                    <p className="mt-1 font-bold text-[#18181B]">{customerNameOf(detail)}</p>
                    {pick(detail, ["siteAddress", "address"]) && (
                      <p className="mt-0.5 text-[#71717A] inline-flex items-start gap-1">
                        <MapPin className="w-3 h-3 mt-0.5 shrink-0" />
                        {String(pick(detail, ["siteAddress", "address"]))}
                      </p>
                    )}
                  </div>
                  <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Validity</p>
                    <p className="mt-1 font-bold text-[#18181B] inline-flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      {pick(detail, ["validUntil", "validityDate", "expiryDate"])
                        ? `Valid until ${formatDate(pick(detail, ["validUntil", "validityDate", "expiryDate"]))}`
                        : "No expiry set"}
                    </p>
                    <p className="mt-0.5 text-[#71717A]">Created {formatDate(pick(detail, ["createdAt", "date"]))}</p>
                  </div>
                </div>

                {(() => {
                  const parsed = parseParityNotes(pick(detail, ["notes", "remarks"]));
                  const m = parsed.meta;
                  const hasMeta = Boolean(
                    m.salesman || m.referenceNo || m.placeOfSupply || m.projectId || m.attachments.length
                  );
                  return (
                    <>
                      {hasMeta && (
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                          {m.salesman && (
                            <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                              <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Salesman</p>
                              <p className="mt-1 font-bold text-[#18181B]">{m.salesman}</p>
                            </div>
                          )}
                          {m.referenceNo && (
                            <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                              <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Reference No</p>
                              <p className="mt-1 font-bold text-[#18181B]">{m.referenceNo}</p>
                            </div>
                          )}
                          {m.placeOfSupply && (
                            <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                              <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Place of supply</p>
                              <p className="mt-1 font-bold text-[#18181B]">{m.placeOfSupply} · {m.currency || "PKR"}</p>
                            </div>
                          )}
                          {m.projectId && (
                            <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                              <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Project</p>
                              <Link href={`/projects/dashboard?project=${encodeURIComponent(m.projectId)}`} className="mt-1 inline-flex items-center gap-1 font-bold text-[#0D7A5F] hover:underline">
                                {m.projectName || "Open project"} <ArrowUpRight className="w-3 h-3" />
                              </Link>
                            </div>
                          )}
                          {m.attachments.length > 0 && (
                            <div className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3 col-span-2 sm:col-span-3">
                              <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Attachments</p>
                              <div className="mt-1.5 flex flex-wrap gap-2">
                                {m.attachments.map((att, i) => (
                                  <a
                                    key={i}
                                    href={att.dataUrl}
                                    download={att.name}
                                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#E4E4E7] bg-white px-2.5 py-1.5 font-bold text-[#0D7A5F] hover:border-[#0D7A5F]/60 transition"
                                  >
                                    <Paperclip className="w-3.5 h-3.5" /> {att.name}
                                  </a>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                      {parsed.userNotes && (
                        <p className="text-xs text-[#52525B] rounded-xl border border-[#E4E4E7] bg-white px-3.5 py-3 whitespace-pre-wrap">
                          {parsed.userNotes}
                        </p>
                      )}
                    </>
                  );
                })()}

                <div>
                  <h3 className="text-[11px] font-extrabold uppercase tracking-widest text-[#52525B] mb-2">Line items</h3>
                  <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
                    <table className="w-full">
                      <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                        <tr>
                          <th className={TH_CLS}>Description</th>
                          <th className={TH_CLS}>Unit</th>
                          <th className={cn(TH_CLS, "text-right")}>Qty</th>
                          <th className={cn(TH_CLS, "text-right")}>Rate</th>
                          <th className={cn(TH_CLS, "text-right")}>Amount</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#F4F4F5]">
                        {items.map((item, idx) => (
                          <tr key={item.id || idx}>
                            <td className={cn(TD_CLS, "whitespace-normal font-medium")}>
                              {item.itemNo ? <span className="font-bold text-[#0D7A5F]">{String(item.itemNo)} </span> : null}
                              {String(pick(item, ["description", "name", "itemName", "title"]) || "—")}
                              {[item.section, item.model ? `Model: ${item.model}` : "", item.capacity ? `TR: ${item.capacity}` : "",
                                detail.showMaterialLabour !== false && (item.materialRate || item.labourRate)
                                  ? `Material ${formatCurrency(num(item.materialRate))} + Labour ${formatCurrency(num(item.labourRate))}` : "",
                                item.lineNotes].filter(Boolean).length > 0 && (
                                <span className="block text-[11px] font-normal text-[#71717A]">
                                  {[item.section, item.model ? `Model: ${item.model}` : "", item.capacity ? `TR: ${item.capacity}` : "",
                                    detail.showMaterialLabour !== false && (item.materialRate || item.labourRate)
                                      ? `Material ${formatCurrency(num(item.materialRate))} + Labour ${formatCurrency(num(item.labourRate))}` : "",
                                    item.lineNotes].filter(Boolean).join(" · ")}
                                </span>
                              )}
                            </td>
                            <td className={cn(TD_CLS, "text-[#71717A]")}>{String(pick(item, ["unit", "uom"]) || "unit")}</td>
                            <td className={cn(TD_CLS, "text-right tabular-nums")}>{itemQty(item).toLocaleString("en-PK")}</td>
                            <td className={cn(TD_CLS, "text-right tabular-nums")}>{formatCurrency(itemRate(item))}</td>
                            <td className={cn(TD_CLS, "text-right font-bold tabular-nums")}>{formatCurrency(itemAmount(item))}</td>
                          </tr>
                        ))}
                        {items.length === 0 && (
                          <tr>
                            <td colSpan={5} className="px-3 py-6 text-center text-xs text-[#71717A]">
                              No line items on this document.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-3 ml-auto w-64 space-y-1 text-xs">
                    <div className="flex justify-between text-[#52525B]">
                      <span>Subtotal{tax > 0 ? ` (excl. ${String(detail.taxLabel || "GST")})` : ""}</span>
                      <span className="tabular-nums font-semibold">{formatCurrency(subtotal)}</span>
                    </div>
                    {discount > 0 && (
                      <div className="flex justify-between text-[#52525B]">
                        <span>Discount</span>
                        <span className="tabular-nums font-semibold">− {formatCurrency(discount)}</span>
                      </div>
                    )}
                    {tax > 0 && (
                      <div className="flex justify-between text-[#52525B]">
                        <span>{String(detail.taxLabel || "GST")}{num(detail.taxRate) > 0 ? ` (${num(detail.taxRate)}% ${detail.gstMode === "inclusive" ? "inclusive" : "exclusive"})` : ""}</span>
                        <span className="tabular-nums font-semibold">{formatCurrency(tax)}</span>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-[#E4E4E7] pt-1.5 text-sm font-extrabold text-[#18181B]">
                      <span>Total</span>
                      <span className="tabular-nums">{formatCurrency(totalOf(detail))}</span>
                    </div>
                  </div>
                </div>

                {detail.terms && (
                  <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] px-3.5 py-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Terms &amp; Conditions</p>
                    <p className="mt-1 text-xs text-[#52525B] whitespace-pre-wrap">{String(detail.terms)}</p>
                    {(detail.preparedBy || detail.checkedBy || detail.verifiedBy) && (
                      <p className="mt-2 text-[11px] text-[#71717A]">
                        Prepared by: {String(detail.preparedBy || "—")} · Checked by: {String(detail.checkedBy || "—")} · Verified by: {String(detail.verifiedBy || "—")}
                      </p>
                    )}
                  </div>
                )}

                {conversionLink && (
                  <Link
                    href={conversionLink.href}
                    className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-bold text-emerald-900 hover:border-[#0D7A5F]/60 transition"
                  >
                    <span className="inline-flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-[#0D7A5F]" /> Done — {conversionLink.label.toLowerCase()}
                    </span>
                    <ArrowRight className="w-4 h-4 text-[#0D7A5F]" />
                  </Link>
                )}

                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => printDocument(detail, KIND_LABEL[normKind(detail)], normKind(detail) === "QUOTATION" ? "QTN" : "EST")} className={GHOST_BTN}>
                    <Printer className="w-3.5 h-3.5" /> Print
                  </button>
                  <button type="button" onClick={exportCsv} className={GHOST_BTN}>
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                  <button
                    type="button"
                    className={GHOST_BTN}
                    title="Export this document to Excel in the fixed BOQ format with formulas"
                    onClick={async () => {
                      try {
                        await downloadEstimateExcel(detail.id, docNumberOf(detail, "EST"));
                      } catch (e: any) {
                        toastNotify.error(e?.message || "Excel export failed");
                      }
                    }}
                  >
                    <Download className="w-3.5 h-3.5" /> Export Excel
                  </button>
                  {status === "DRAFT" && canCreate && (
                    <button type="button" disabled={busy !== null} onClick={() => editEstimate(detail)} className={GHOST_BTN}>
                      <Pencil className="w-3.5 h-3.5" /> Edit Draft
                    </button>
                  )}
                  {status === "DRAFT" && canCreate && (
                    <button type="button" disabled={busy !== null} onClick={() => deleteEstimate(detail)} className="h-9 px-3 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-xs font-bold text-rose-700 inline-flex items-center gap-1.5 transition disabled:opacity-50">
                      <Trash2 className="w-3.5 h-3.5" /> Delete Draft
                    </button>
                  )}
                </div>

                {!terminal && (
                  <div>
                    <h3 className="text-[11px] font-extrabold uppercase tracking-widest text-[#52525B] mb-2">Status</h3>
                    <div className="flex flex-wrap gap-2">
                      {status === "DRAFT" && canCreate && (
                        <button type="button" disabled={busy !== null} onClick={() => updateStatus(detail, "sent")} className={GHOST_BTN}>
                          <Send className="w-3.5 h-3.5" /> Mark Sent
                        </button>
                      )}
                      {["DRAFT", "SENT", "PENDING"].includes(status) && canApprove && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => updateStatus(detail, "approved")}
                          className="h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center gap-1.5 transition disabled:opacity-50"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" /> Approve
                        </button>
                      )}
                      {["DRAFT", "SENT", "PENDING"].includes(status) && canApprove && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => updateStatus(detail, "rejected")}
                          className="h-9 px-3 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-xs font-bold text-rose-700 inline-flex items-center gap-1.5 transition disabled:opacity-50"
                        >
                          <Ban className="w-3.5 h-3.5" /> Reject
                        </button>
                      )}
                      {canCreate && ["DRAFT", "SENT", "APPROVED"].includes(status) && (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => updateStatus(detail, "cancelled")}
                          className={GHOST_BTN}
                        >
                          <Ban className="w-3.5 h-3.5" /> Cancel Document
                        </button>
                      )}
                      {status === "APPROVED" && (
                        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700">
                          <CheckCircle2 className="w-4 h-4" /> Approved — ready to convert below
                        </span>
                      )}
                      {["DRAFT", "SENT", "PENDING"].includes(status) && !canApprove && (
                        <span className="text-[11px] text-[#71717A]">Approval is a manager step (estimates.approve); the creator cannot approve their own document.</span>
                      )}
                    </div>
                  </div>
                )}
                {terminal && (
                  <p className="text-xs text-[#71717A]">
                    This document is {statusLabel(status).toLowerCase()} and can no longer be converted.
                    Create a fresh {KIND_LABEL[normKind(detail)].toLowerCase()} if the customer comes back.
                  </p>
                )}

                {!terminal && status !== "APPROVED" && status !== "CONVERTED" && (
                  <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
                    Approve this document first — conversion to sale order, project, job, challan or invoice opens after manager approval. Quotations and estimates never deduct stock; the invoice deducts product lines once.
                  </p>
                )}
                {!terminal && (status === "APPROVED" || status === "CONVERTED") && (
                  <div className="rounded-2xl border border-[#0D7A5F]/25 bg-emerald-50/50 p-4">
                    <h3 className="text-[11px] font-extrabold uppercase tracking-widest text-[#0A624C]">Convert</h3>
                    <p className="text-[11px] text-[#52525B] mt-1">
                      Line items, customer and totals carry over — nothing is re-typed. For a partial invoice or challan, set the quantity per line below (defaults to what remains uninvoiced).
                    </p>
                    {items.length > 0 && (
                      <div className="mt-3 space-y-1.5">
                        {items.map((item, idx) => (
                          <div key={item.id || idx} className="flex items-center gap-2 text-[11px]">
                            <span className="flex-1 truncate font-medium text-[#27272A]">{String(pick(item, ["description", "name"]) || "Item")}</span>
                            <span className="text-[#71717A] tabular-nums">
                              {num(item.qtyInvoiced)}/{itemQty(item)} invoiced · {num(item.qtyDelivered)}/{itemQty(item)} delivered
                            </span>
                            <input
                              value={lineQty[item.id] ?? ""}
                              onChange={(e) => setLineQty((prev) => ({ ...prev, [item.id]: e.target.value }))}
                              inputMode="decimal"
                              aria-label={`Quantity for ${String(pick(item, ["description"]) || "line")}`}
                              className={cn(INPUT_CLS, "w-20 h-8 text-right tabular-nums")}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {convertButtons.filter((b) => b.existing && b.keepCreate).map((btn) => (
                        <Link key={`existing-${btn.action}`} href={btn.existing!.href} className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1">
                          {btn.existing!.label} <ArrowUpRight className="w-3 h-3" />
                        </Link>
                      ))}
                      {detail.sourceJob && (
                        <Link href={`/jobs/${encodeURIComponent(detail.sourceJob.id)}`} className="text-[11px] font-bold text-[#0D7A5F] hover:underline">
                          Raised from job {detail.sourceJob.jobNumber}
                        </Link>
                      )}
                    </div>
                    <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {convertButtons.map((btn) =>
                        btn.existing && !btn.keepCreate ? (
                          <Link
                            key={btn.action}
                            href={btn.existing.href}
                            className="h-10 px-3 rounded-xl bg-white border border-emerald-200 text-xs font-bold text-[#0A624C] inline-flex items-center justify-between hover:border-[#0D7A5F]/60 transition"
                          >
                            <span className="inline-flex items-center gap-2">
                              <btn.icon className="w-4 h-4 text-[#0D7A5F]" /> {btn.existing.label}
                            </span>
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </Link>
                        ) : btn.allowed ? (
                          pendingConvert === btn.action ? (
                            <span key={btn.action} className="flex gap-1.5">
                              <button
                                type="button"
                                disabled={busy !== null}
                                onClick={() => convert(detail, btn.action, `${btn.label} — done`, btn.extra || {})}
                                className="flex-1 h-10 px-3 rounded-xl bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition disabled:opacity-50"
                              >
                                {busy === btn.action ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                                Confirm
                              </button>
                              <button type="button" onClick={() => setPendingConvert(null)} className={cn(GHOST_BTN, "h-10 rounded-xl")}>
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              key={btn.action}
                              type="button"
                              onClick={() => setPendingConvert(btn.action)}
                              className="h-10 px-3 rounded-xl bg-white border border-[#E4E4E7] text-xs font-bold text-[#27272A] inline-flex items-center gap-2 hover:border-[#0D7A5F]/60 hover:text-[#0A624C] transition text-left"
                            >
                              <btn.icon className="w-4 h-4 text-[#0D7A5F]" /> {btn.label}
                            </button>
                          )
                        ) : null
                      )}
                    </div>
                    {!canConvert && !canInvoice && !canChallan && (
                      <p className="mt-2 text-[11px] text-[#71717A]">
                        Your role can view this document but not convert it (needs estimates.convert).
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
      </SideDrawer>

      {/* ------------------------------------------------ Create drawer */}
      <SideDrawer
        isOpen={Boolean(createMode)}
        onClose={() => setCreateMode(null)}
        width="max-w-2xl"
        title={
          createMode?.type === "direct_invoice"
            ? "New Direct Invoice"
            : editingId
              ? `Edit ${KIND_LABEL[formKind]} (draft)`
              : `New ${KIND_LABEL[formKind]}`
        }
        subtitle={
          createMode?.type === "direct_invoice"
            ? "Billed straight to the customer — lands in the same invoice series"
            : "Line items carry through approval, conversion, challan and invoice"
        }
        footer={
          <>
            <span className="mr-auto text-xs font-bold text-[#52525B]">
              Subtotal {formatCurrency(formGst.subtotalExclTax)}
              {formDiscount > 0 && <> · Discount −{formatCurrency(formDiscount)}</>}
              {formTax > 0 && <> · {formTaxLabel || "GST"} {formatCurrency(formTax)} ({formGstMode})</>}
              {" "}· Total <span className="text-sm font-extrabold text-[#18181B] tabular-nums">{formatCurrency(formTotal)}</span>
            </span>
            <button type="button" onClick={() => setCreateMode(null)} className={GHOST_BTN}>
              Cancel
            </button>
            <button type="button" disabled={busy === "create"} onClick={submitCreate} className={PRIMARY_BTN}>
              {busy === "create" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              {createMode?.type === "direct_invoice" ? "Create Invoice" : editingId ? `Save ${KIND_LABEL[formKind]}` : `Create ${KIND_LABEL[formKind]}`}
            </button>
          </>
        }
      >
        {createMode && (
          <div className="space-y-4">
            {formError && (
              <p role="alert" className="flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-700">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" /> {formError}
              </p>
            )}
            {createMode.type === "estimate" && (
              <div>
                <label className={LABEL_CLS}>Document kind</label>
                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-[#F4F4F5] border border-[#E4E4E7]">
                  {(["ESTIMATE", "BOQ", "QUOTATION"] as EstimateKind[]).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setFormKind(k)}
                      className={cn(
                        "h-8 rounded-lg text-xs font-bold transition inline-flex items-center justify-center gap-1.5",
                        formKind === k ? "bg-[#0D7A5F] text-white shadow-xs" : "text-[#52525B] hover:text-[#18181B]"
                      )}
                    >
                      {k === "BOQ" ? <Layers className="w-3.5 h-3.5" /> : k === "QUOTATION" ? <FileText className="w-3.5 h-3.5" /> : <Calculator className="w-3.5 h-3.5" />}
                      {KIND_LABEL[k]}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {sourceJobId && (
              <p className="rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-2.5 text-xs font-semibold text-teal-900">
                Raised from job {sourceJobLabel} — customer, site and lines prefilled from the visit.
              </p>
            )}
            <div>
              <label className={LABEL_CLS}>Customer *</label>
              <SearchableSelect
                options={customers.map((c) => ({
                  value: c.id,
                  label: c.name,
                  subLabel: [c.phone, c.addressText].filter(Boolean).join(" · "),
                }))}
                value={formCustomerId}
                onChange={(value: string) => {
                  setFormCustomerId(value || "");
                  const customer = customers.find((c) => c.id === value);
                  if (customer) {
                    setFormCustomerName(customer.name || "");
                    if (!formSite && customer.addressText) setFormSite(customer.addressText);
                    // Salesman defaults to the customer's recovery owner (#35).
                    if (customer.salesmanName) setFormSalesman(String(customer.salesmanName));
                  }
                }}
                placeholder={customersLoaded ? "Search customers…" : "Loading customers…"}
                clearable
              />
              <input
                value={formCustomerId ? "" : formCustomerName}
                onChange={(e) => setFormCustomerName(e.target.value)}
                disabled={Boolean(formCustomerId)}
                placeholder="…or type a walk-in customer name"
                className={cn(INPUT_CLS, "mt-2 disabled:opacity-50")}
              />
              <div className="mt-2 flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => { setNewCustomerOpen((v) => !v); setNcError(null); }}
                  className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                >
                  <UserPlus className="w-3.5 h-3.5" /> New customer
                </button>
                {selectedCustomer && (
                  <button
                    type="button"
                    onClick={() => setShowCustomerDetails((v) => !v)}
                    className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                  >
                    <Eye className="w-3.5 h-3.5" /> {showCustomerDetails ? "Hide" : "View"} customer details
                  </button>
                )}
                <span className="text-[11px] font-semibold text-[#71717A]">Currency: PKR</span>
              </div>

              {newCustomerOpen && (
                <div className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3.5 space-y-2.5">
                  <p className="text-[11px] font-extrabold uppercase tracking-widest text-[#0D7A5F]">
                    Create customer without leaving this document
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input value={ncName} onChange={(e) => setNcName(e.target.value)} placeholder="Customer name *" className={INPUT_CLS} />
                    <input value={ncPhone} onChange={(e) => setNcPhone(e.target.value)} placeholder="Phone, 11 digits *" inputMode="tel" className={INPUT_CLS} />
                    <input value={ncEmail} onChange={(e) => setNcEmail(e.target.value)} placeholder="Email (optional)" inputMode="email" className={INPUT_CLS} />
                    <input value={ncAddress} onChange={(e) => setNcAddress(e.target.value)} placeholder="Address *" className={INPUT_CLS} />
                  </div>
                  {ncError && (
                    <p role="alert" className="text-xs font-semibold text-rose-600">{ncError}</p>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <button type="button" disabled={ncBusy} onClick={submitInlineCustomer} className={PRIMARY_BTN}>
                      {ncBusy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />}
                      Create &amp; select customer
                    </button>
                    {ncExisting && (
                      <button type="button" onClick={useExistingCustomer} className={GHOST_BTN}>
                        Use existing: {ncExisting.name}
                      </button>
                    )}
                    <button type="button" onClick={() => setNewCustomerOpen(false)} className={GHOST_BTN}>Cancel</button>
                  </div>
                  <p className="text-[11px] text-[#71717A]">Line items already typed stay as they are.</p>
                </div>
              )}

              {selectedCustomer && showCustomerDetails && (
                <div className="mt-3 rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5 text-xs space-y-1">
                  <p className="font-bold text-[#18181B]">{selectedCustomer.name}</p>
                  {selectedCustomer.phone && <p className="text-[#52525B]">Phone: {selectedCustomer.phone}</p>}
                  {selectedCustomer.email && <p className="text-[#52525B]">Email: {selectedCustomer.email}</p>}
                  {selectedCustomer.addressText && <p className="text-[#52525B]">Address: {selectedCustomer.addressText}</p>}
                  {selectedCustomer.ntnNumber && <p className="text-[#52525B]">NTN: {selectedCustomer.ntnNumber}</p>}
                  {selectedCustomer.strnNumber && <p className="text-[#52525B]">STRN: {selectedCustomer.strnNumber}</p>}
                  {selectedCustomer.salesmanName && <p className="text-[#52525B]">Salesman (recovery owner): {selectedCustomer.salesmanName}</p>}
                  <Link href="/customers" className="inline-flex items-center gap-1 font-bold text-[#0D7A5F] hover:underline">
                    Open Customer 360 <ArrowUpRight className="w-3 h-3" />
                  </Link>
                </div>
              )}

              {selectedCustomer && (() => {
                const outstanding = customerOutstanding(invoices, selectedCustomer.id);
                const credit = assessCredit(selectedCustomer, outstanding, formTotal);
                return (
                  <div className={cn(
                    "mt-3 rounded-xl border p-3.5 text-xs",
                    credit.overLimit ? "border-amber-300 bg-amber-50" : "border-[#E4E4E7] bg-[#FAFAFA]"
                  )}>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Customer balance</p>
                        <p className="mt-0.5 font-extrabold tabular-nums text-[#18181B]">{formatCurrency(credit.outstanding)}</p>
                      </div>
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Credit limit</p>
                        <p className="mt-0.5 font-extrabold tabular-nums text-[#18181B]">
                          {credit.creditLimit > 0 ? formatCurrency(credit.creditLimit) : "Not set"}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">Credit available</p>
                        <p className="mt-0.5 font-extrabold tabular-nums text-[#18181B]">
                          {credit.available === null ? "—" : formatCurrency(credit.available)}
                        </p>
                      </div>
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">This document</p>
                        <p className="mt-0.5 font-extrabold tabular-nums text-[#18181B]">{formatCurrency(formTotal)}</p>
                      </div>
                    </div>
                    <p className="mt-2 text-[11px] text-[#71717A]">
                      {credit.creditApproved
                        ? `Credit approved${credit.creditTermsDays > 0 ? `, ${credit.creditTermsDays}-day terms` : ""}. `
                        : "No credit approval on this customer — cash / advance terms unless a manager approves credit. "}
                      Balance is open invoices loaded in this workspace.
                    </p>
                    {credit.overLimit && (
                      <p role="alert" className="mt-1.5 flex items-center gap-1.5 font-bold text-amber-800">
                        <AlertCircle className="w-3.5 h-3.5" />
                        Balance + this document exceeds the credit limit by {formatCurrency(credit.outstanding + formTotal - credit.creditLimit)}. The estimate can still be saved; invoicing on credit needs manager approval.
                      </p>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={LABEL_CLS}>Site address</label>
                <input
                  value={formSite}
                  onChange={(e) => setFormSite(e.target.value)}
                  placeholder="Where the work / delivery happens"
                  className={INPUT_CLS}
                />
              </div>
              {createMode.type === "estimate" && (
                <div>
                  <label className={LABEL_CLS}>Expiry date</label>
                  <DateField value={formValidUntil} onChange={(e) => setFormValidUntil(e.target.value)} className={INPUT_CLS} />
                  <p className="mt-1 text-[11px] text-[#71717A]">Defaults to 30 days. Prices hold until this date.</p>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={LABEL_CLS}>Salesman</label>
                <input
                  value={formSalesman}
                  onChange={(e) => setFormSalesman(e.target.value)}
                  placeholder="Who owns this sale / recovery"
                  className={INPUT_CLS}
                  list="estimate-salesmen"
                />
                <datalist id="estimate-salesmen">
                  {salesmanOptions.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
              </div>
              <div>
                <label className={LABEL_CLS}>Reference No</label>
                <input
                  value={formReferenceNo}
                  onChange={(e) => setFormReferenceNo(e.target.value)}
                  placeholder="Customer PO / reference (optional)"
                  className={INPUT_CLS}
                />
              </div>
              <div>
                <label className={LABEL_CLS}>Place of supply</label>
                <select
                  value={formPlaceOfSupply}
                  onChange={(e) => setFormPlaceOfSupply(e.target.value)}
                  className={INPUT_CLS}
                >
                  {PLACES_OF_SUPPLY.map((place) => (
                    <option key={place} value={place}>{place}</option>
                  ))}
                </select>
              </div>
              {formProjectsState === "loaded" && (
                <div>
                  <label className={LABEL_CLS}>Project (optional)</label>
                  <select
                    value={formProjectId}
                    onChange={(e) => setFormProjectId(e.target.value)}
                    className={INPUT_CLS}
                  >
                    <option value="">No project</option>
                    {formProjects
                      .filter((pr) => !formCustomerId || pr.customerId === formCustomerId || pr.customer?.id === formCustomerId)
                      .map((pr) => (
                        <option key={pr.id} value={pr.id}>
                          {[pr.projectNumber, pr.name].filter(Boolean).join(" — ")}
                        </option>
                      ))}
                  </select>
                  {formCustomerId && formProjects.every((pr) => pr.customerId !== formCustomerId && pr.customer?.id !== formCustomerId) && (
                    <p className="mt-1 text-[11px] text-[#71717A]">No projects for this customer yet — a BOQ can create one on conversion.</p>
                  )}
                </div>
              )}
            </div>

            <div>
              <label className={LABEL_CLS}>Select / scan item</label>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <ScanBarcode className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#A1A1AA]" />
                  <input
                    value={scanSku}
                    onChange={(e) => setScanSku(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addScannedSku();
                      }
                    }}
                    placeholder="Scan barcode or type SKU, then Enter"
                    className={cn(INPUT_CLS, "pl-8")}
                  />
                </div>
                <button type="button" onClick={addScannedSku} className={GHOST_BTN}>Add by SKU</button>
              </div>
              {scanMessage && <p className="mt-1.5 text-[11px] font-semibold text-[#52525B]">{scanMessage}</p>}
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <label className={cn(LABEL_CLS, "mb-0")}>Line items *</label>
                <button
                  type="button"
                  onClick={() => setFormItems((prev) => [...prev, blankItem()])}
                  className="text-[11px] font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                >
                  <Plus className="w-3 h-3" /> Add line
                </button>
              </div>
              <div className="space-y-2">
                <div className="hidden sm:grid grid-cols-[1fr_84px_76px_110px_110px_32px] gap-2 px-1 text-[10px] font-bold uppercase tracking-widest text-[#71717A]">
                  <span>Description</span>
                  <span>Unit</span>
                  <span className="text-right">Qty</span>
                  <span className="text-right">Rate (PKR)</span>
                  <span className="text-right">Amount</span>
                  <span />
                </div>
                {formItems.map((item, idx) => (
                  <div
                    key={idx}
                    className={cn("space-y-1.5 rounded-xl", dragIndex === idx && "opacity-50")}
                    draggable={dragArmed === idx}
                    onDragStart={() => setDragIndex(idx)}
                    onDragEnd={() => { setDragIndex(null); setDragArmed(null); }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragIndex !== null) moveItem(dragIndex, idx);
                      setDragIndex(null);
                    }}
                  >
                  <div className="flex items-center gap-2">
                    <select
                      value={item.productId}
                      aria-label="Warehouse product (optional)"
                      onChange={(e) => {
                        const product = products.find((x) => x.id === e.target.value);
                        setFormItems((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? {
                                  ...p,
                                  productId: e.target.value,
                                  description: product ? String(product.name || p.description) : p.description,
                                  unit: product ? String(product.unit || p.unit) : p.unit,
                                  rate: product && num(product.unitPrice) > 0 ? String(product.unitPrice) : p.rate,
                                }
                              : p
                          )
                        );
                      }}
                      className={cn(INPUT_CLS, "flex-1")}
                    >
                      <option value="">Free-text / service line (no stock deduction)</option>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.sku ? `${product.sku} — ` : ""}{product.name} · stock {num(product.stockQuantity)} {product.unit || ""}
                        </option>
                      ))}
                    </select>
                    {item.productId && (() => {
                      const product = products.find((x) => x.id === item.productId);
                      const stock = num(product?.stockQuantity);
                      return num(item.qty) > stock ? (
                        <span className="text-[11px] font-bold text-amber-700 whitespace-nowrap">
                          Only {stock} in stock — invoice will be blocked
                        </span>
                      ) : (
                        <span className="text-[11px] font-semibold text-emerald-700 whitespace-nowrap">{stock} in stock</span>
                      );
                    })()}
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-[1fr_84px_76px_110px_110px_32px] gap-2 items-center">
                    <input
                      value={item.description}
                      onChange={(e) =>
                        setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, description: e.target.value } : p)))
                      }
                      placeholder="e.g. Split AC 1.5 ton supply & install"
                      className={cn(INPUT_CLS, "col-span-2 sm:col-span-1")}
                    />
                    <input
                      value={item.unit}
                      onChange={(e) =>
                        setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, unit: e.target.value } : p)))
                      }
                      placeholder="unit"
                      className={INPUT_CLS}
                      list="estimate-units"
                    />
                    <input
                      value={item.qty}
                      onChange={(e) =>
                        setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, qty: e.target.value } : p)))
                      }
                      inputMode="decimal"
                      placeholder="1"
                      className={cn(INPUT_CLS, "text-right tabular-nums")}
                    />
                    <input
                      value={item.rate}
                      onChange={(e) =>
                        setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, rate: e.target.value } : p)))
                      }
                      inputMode="decimal"
                      placeholder="0"
                      className={cn(INPUT_CLS, "text-right tabular-nums")}
                    />
                    <span className="text-right text-xs font-bold tabular-nums text-[#18181B]">
                      {formatCurrency(num(item.qty) * (num(item.rate) || num(item.materialRate) + num(item.labourRate)))}
                    </span>
                    <span className="flex items-center gap-0.5">
                      <span title="Drag to reorder" className="cursor-grab text-[#A1A1AA]" onMouseDown={() => setDragArmed(idx)} onMouseUp={() => setDragArmed(null)}><GripVertical className="w-3.5 h-3.5" /></span>
                      <button type="button" aria-label="Move line up" disabled={idx === 0} onClick={() => moveItem(idx, idx - 1)} className="p-0.5 rounded text-[#A1A1AA] hover:text-[#0D7A5F] disabled:opacity-30">
                        <ChevronUp className="w-3.5 h-3.5" />
                      </button>
                      <button type="button" aria-label="Move line down" disabled={idx === formItems.length - 1} onClick={() => moveItem(idx, idx + 1)} className="p-0.5 rounded text-[#A1A1AA] hover:text-[#0D7A5F] disabled:opacity-30">
                        <ChevronDown className="w-3.5 h-3.5" />
                      </button>
                    </span>
                    <button
                      type="button"
                      aria-label="Remove line"
                      disabled={formItems.length === 1}
                      onClick={() => setFormItems((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1.5 rounded-lg text-[#A1A1AA] hover:text-rose-600 hover:bg-rose-50 transition disabled:opacity-30"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {createMode.type === "estimate" && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      <input value={item.section} aria-label="Section"
                        onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, section: e.target.value } : p)))}
                        placeholder="Section" className={INPUT_CLS} />
                      <input value={item.itemNo} aria-label="Item No"
                        onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, itemNo: e.target.value } : p)))}
                        placeholder="Item No (1, a)…)" className={INPUT_CLS} />
                      {(formShowMaterialLabour || item.materialRate || item.labourRate) && (
                        <>
                          <input value={item.materialRate} aria-label="Material Rate" inputMode="decimal"
                            onChange={(e) => setFormItems((prev) => prev.map((p, i) => {
                              if (i !== idx) return p;
                              const next = { ...p, materialRate: e.target.value };
                              if (!p.rate || num(p.rate) === num(p.materialRate) + num(p.labourRate))
                                next.rate = String(num(e.target.value) + num(p.labourRate) || "");
                              return next;
                            }))}
                            placeholder="Material Rate" className={cn(INPUT_CLS, "text-right tabular-nums")} />
                          <input value={item.labourRate} aria-label="Labour Rate" inputMode="decimal"
                            onChange={(e) => setFormItems((prev) => prev.map((p, i) => {
                              if (i !== idx) return p;
                              const next = { ...p, labourRate: e.target.value };
                              if (!p.rate || num(p.rate) === num(p.materialRate) + num(p.labourRate))
                                next.rate = String(num(p.materialRate) + num(e.target.value) || "");
                              return next;
                            }))}
                            placeholder="Labour Rate" className={cn(INPUT_CLS, "text-right tabular-nums")} />
                        </>
                      )}
                      {(formShowModelTr || item.model || item.capacity) && (
                        <>
                          <input value={item.model} aria-label="Model"
                            onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, model: e.target.value } : p)))}
                            placeholder="Model" className={INPUT_CLS} />
                          <input value={item.capacity} aria-label="TR / Capacity"
                            onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, capacity: e.target.value } : p)))}
                            placeholder="TR / Capacity" className={INPUT_CLS} />
                        </>
                      )}
                      <input value={item.taxPercent} aria-label="Line Tax percent, blank means no tax" inputMode="decimal"
                        onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, taxPercent: e.target.value } : p)))}
                        placeholder="Tax % (blank = no tax)" className={cn(INPUT_CLS, "text-right tabular-nums")} />
                      <input value={item.lineNotes} aria-label="Line notes"
                        onChange={(e) => setFormItems((prev) => prev.map((p, i) => (i === idx ? { ...p, lineNotes: e.target.value } : p)))}
                        placeholder="Line notes" className={INPUT_CLS} />
                    </div>
                  )}
                  </div>
                ))}
                <p className="text-[11px] text-[#71717A]">
                  Pick a warehouse product to link the line — stock deducts only when the invoice is raised, never on the estimate, quotation, sale order or challan.
                  {createMode.type === "estimate" && " BOQ columns: Section, Item No, Material/Labour split (sale rate = split sum when blank), Model, TR/Capacity, Tax % blank = no tax."}
                </p>
                <datalist id="estimate-units">
                  {["unit", "pcs", "set", "job", "sq ft", "rft", "kg", "litre", "day", "hour"].map((u) => (
                    <option key={u} value={u} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div>
                <label className={LABEL_CLS}>Discount %</label>
                <input
                  value={formDiscountPercent}
                  onChange={(e) => setFormDiscountPercent(e.target.value)}
                  inputMode="decimal"
                  placeholder="0"
                  aria-label="Discount percent"
                  className={cn(INPUT_CLS, "text-right tabular-nums")}
                />
                <p className="mt-1 text-[11px] text-[#71717A]">− {formatCurrency(formDiscount)} on the subtotal</p>
              </div>
              <div>
                <label className={LABEL_CLS}>GST</label>
                <select
                  value={formGstMode}
                  onChange={(e) => {
                    const mode = e.target.value as GstMode;
                    setFormGstMode(mode);
                    if (mode !== "none" && formTaxRate === "")
                      setFormTaxRate(String(boqTemplate.defaultTaxRate || 18));
                  }}
                  aria-label="GST mode"
                  className={INPUT_CLS}
                >
                  <option value="none">No GST</option>
                  <option value="exclusive">GST exclusive (add)</option>
                  <option value="inclusive">GST inclusive (extract)</option>
                </select>
                <p className="mt-1 text-[11px] text-[#71717A]">
                  {formGstMode === "none"
                    ? "No GST line on print/export"
                    : formGstMode === "inclusive"
                      ? `${formatCurrency(formTax)} extracted from rates`
                      : `${formatCurrency(formTax)} added on discounted subtotal`}
                </p>
              </div>
              <div>
                <label className={LABEL_CLS}>{formTaxLabel || "GST"} rate %</label>
                <input
                  value={formTaxRate}
                  onChange={(e) => setFormTaxRate(e.target.value)}
                  inputMode="decimal"
                  placeholder="18"
                  disabled={formGstMode === "none"}
                  aria-label="GST rate percent"
                  className={cn(INPUT_CLS, "text-right tabular-nums disabled:opacity-50")}
                />
                <p className="mt-1 text-[11px] text-[#71717A]">Editable, default 18%. Blank tax = no GST.</p>
              </div>
              <div>
                <label className={LABEL_CLS}>Tax label</label>
                <input
                  value={formTaxLabel}
                  onChange={(e) => setFormTaxLabel(e.target.value)}
                  placeholder="GST"
                  aria-label="Tax label"
                  className={INPUT_CLS}
                />
              </div>
            </div>

            {createMode.type === "estimate" && (
              <div className="space-y-3 rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5">
                <div className="flex flex-wrap gap-4 text-xs font-semibold text-[#52525B]">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={formShowMaterialLabour}
                      onChange={(e) => setFormShowMaterialLabour(e.target.checked)}
                      className="h-4 w-4 accent-[#0D7A5F]" />
                    Show Material / Labour split
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={formShowModelTr}
                      onChange={(e) => setFormShowModelTr(e.target.checked)}
                      className="h-4 w-4 accent-[#0D7A5F]" />
                    Show Model / TR columns
                  </label>
                </div>
                <div>
                  <label className={LABEL_CLS}>Terms &amp; conditions (prints / exports with the document)</label>
                  <textarea
                    value={formTerms}
                    onChange={(e) => setFormTerms(e.target.value)}
                    rows={4}
                    placeholder="Payment, delivery, tax and validity terms…"
                    className={cn(INPUT_CLS, "h-auto py-2.5 resize-none bg-white")}
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className={LABEL_CLS}>Prepared by</label>
                    <input value={formPreparedBy} onChange={(e) => setFormPreparedBy(e.target.value)} className={cn(INPUT_CLS, "bg-white")} />
                  </div>
                  <div>
                    <label className={LABEL_CLS}>Checked by</label>
                    <input value={formCheckedBy} onChange={(e) => setFormCheckedBy(e.target.value)} className={cn(INPUT_CLS, "bg-white")} />
                  </div>
                  <div>
                    <label className={LABEL_CLS}>Verified by</label>
                    <input value={formVerifiedBy} onChange={(e) => setFormVerifiedBy(e.target.value)} className={cn(INPUT_CLS, "bg-white")} />
                  </div>
                </div>
                <div className="ml-auto w-64 space-y-1 text-xs">
                  <div className="flex justify-between text-[#52525B]">
                    <span>Subtotal{formTax > 0 ? ` (excl. ${formTaxLabel || "GST"})` : ""}</span>
                    <span className="tabular-nums font-semibold">{formatCurrency(formGst.subtotalExclTax)}</span>
                  </div>
                  {formDiscount > 0 && (
                    <div className="flex justify-between text-[#52525B]">
                      <span>Discount</span>
                      <span className="tabular-nums font-semibold">− {formatCurrency(formDiscount)}</span>
                    </div>
                  )}
                  {formTax > 0 && (
                    <div className="flex justify-between text-[#52525B]">
                      <span>{formTaxLabel || "GST"} ({formTaxRate === "" ? 18 : num(formTaxRate)}% {formGstMode})</span>
                      <span className="tabular-nums font-semibold">{formatCurrency(formTax)}</span>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-[#E4E4E7] pt-1.5 text-sm font-extrabold text-[#18181B]">
                    <span>Grand Total</span>
                    <span className="tabular-nums">{formatCurrency(formTotal)}</span>
                  </div>
                </div>
              </div>
            )}

            <div>
              <label className={LABEL_CLS}>Attachments</label>
              <label className="flex items-center gap-2 rounded-xl border border-dashed border-[#D4D4D8] bg-[#FAFAFA] px-3.5 py-3 text-xs font-semibold text-[#52525B] cursor-pointer hover:border-[#0D7A5F]/60 transition">
                <Paperclip className="w-4 h-4 text-[#0D7A5F]" />
                Attach image or PDF (max {MAX_ATTACHMENTS} files, about 250 KB total)
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    addAttachments(e.target.files);
                    e.target.value = "";
                  }}
                />
              </label>
              {formAttachments.length > 0 && (
                <ul className="mt-2 space-y-1.5">
                  {formAttachments.map((att, i) => (
                    <li key={i} className="flex items-center justify-between rounded-lg border border-[#E4E4E7] bg-white px-3 py-2 text-xs">
                      <span className="font-semibold text-[#27272A] truncate">{att.name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${att.name}`}
                        onClick={() => setFormAttachments((prev) => prev.filter((_, j) => j !== i))}
                        className="p-1 rounded-lg text-[#A1A1AA] hover:text-rose-600 hover:bg-rose-50 transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {attachmentError && (
                <p role="alert" className="mt-1.5 text-xs font-semibold text-rose-600">{attachmentError}</p>
              )}
            </div>

            <div>
              <label className={LABEL_CLS}>Notes</label>
              <textarea
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                rows={3}
                placeholder="Scope, exclusions, payment terms…"
                className={cn(INPUT_CLS, "h-auto py-2.5 resize-none")}
              />
            </div>

            {formError && (
              <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
                <AlertCircle className="w-3.5 h-3.5" /> {formError}
              </p>
            )}
          </div>
        )}
      </SideDrawer>

      {/* ------------------------------------------------ Payment drawer */}
      <SideDrawer
        isOpen={Boolean(payInvoice)}
        onClose={() => setPayInvoice(null)}
        title="Record Payment"
        subtitle={payInvoice ? `${docNumberOf(payInvoice, "INV")} · ${customerNameOf(payInvoice)}` : ""}
        footer={
          <>
            <button type="button" onClick={() => setPayInvoice(null)} className={GHOST_BTN}>
              Cancel
            </button>
            <button type="button" disabled={busy === "record-payment"} onClick={submitPayment} className={PRIMARY_BTN}>
              {busy === "record-payment" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Wallet className="w-3.5 h-3.5" />}
              Record Receipt
            </button>
          </>
        }
      >
        {payInvoice && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                { label: "Invoice total", value: totalOf(payInvoice) },
                { label: "Already paid", value: paidOf(payInvoice) },
                { label: "Balance due", value: balanceOf(payInvoice) },
              ].map((box) => (
                <div key={box.label} className="rounded-xl bg-[#FAFAFA] border border-[#E4E4E7] p-3">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-[#71717A]">{box.label}</p>
                  <p className="mt-1 text-sm font-extrabold tabular-nums text-[#18181B]">{formatCurrency(box.value)}</p>
                </div>
              ))}
            </div>
            <div>
              <label className={LABEL_CLS}>Amount received (PKR) *</label>
              <input
                value={payAmount}
                onChange={(e) => setPayAmount(e.target.value)}
                inputMode="decimal"
                placeholder="0"
                className={cn(INPUT_CLS, "text-right tabular-nums font-bold")}
              />
              {balanceOf(payInvoice) > 0 && (
                <button
                  type="button"
                  onClick={() => setPayAmount(String(Math.round(balanceOf(payInvoice))))}
                  className="mt-1.5 text-[11px] font-bold text-[#0D7A5F] hover:underline"
                >
                  Pay full balance ({formatCurrency(balanceOf(payInvoice))})
                </button>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={LABEL_CLS}>Method</label>
                <select value={payMethod} onChange={(e) => setPayMethod(e.target.value)} className={INPUT_CLS}>
                  {[
                    { value: "cash", label: "Cash" },
                    { value: "bank", label: "Bank Transfer" },
                    { value: "card", label: "Card" },
                    { value: "cheque", label: "Cheque" },
                    { value: "wallet", label: "Wallet / Online" },
                  ].map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={LABEL_CLS}>Reference</label>
                <input
                  value={payReference}
                  onChange={(e) => setPayReference(e.target.value)}
                  placeholder="Cheque / txn no."
                  className={INPUT_CLS}
                />
              </div>
            </div>
            {payError && (
              <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
                <AlertCircle className="w-3.5 h-3.5" /> {payError}
              </p>
            )}
          </div>
        )}
      </SideDrawer>

      {/* ------------------------------------------------ Sale order drawer */}
      <SideDrawer
        isOpen={Boolean(soDetail)}
        onClose={() => setSoDetail(null)}
        width="max-w-2xl"
        title={soDetail ? `${docNumberOf(soDetail, "SO")} · ${statusLabel(normStatus(soDetail))}` : ""}
        subtitle={soDetail ? customerNameOf(soDetail) : ""}
        footer={
          soDetail && normStatus(soDetail) !== "CANCELLED" ? (
            <>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  runAction("cancel_sale_order", async () => {
                    await post({ action: "cancel_sale_order", saleOrderId: soDetail.id, id: soDetail.id });
                    toastNotify.success("Sale order cancelled — the estimate is approved again");
                    setSoDetail(null);
                    await loadAll(true);
                  })
                }
                className={GHOST_BTN}
              >
                Cancel Sale Order
              </button>
              <span className="mr-auto" />
              <button type="button" disabled={busy !== null || !canChallan} onClick={() => saleOrderAction("sale_order_to_challan", "Delivery challan created from sale order")} className={GHOST_BTN}>
                <Truck className="w-3.5 h-3.5" /> Create Challan (qty below)
              </button>
              <button type="button" disabled={busy !== null || !canInvoice} onClick={() => saleOrderAction("sale_order_to_invoice", "Invoice created from sale order — stock deducted")} className={PRIMARY_BTN}>
                <Receipt className="w-3.5 h-3.5" /> Create Invoice (qty below)
              </button>
            </>
          ) : undefined
        }
      >
        {soDetail && (
          <div className="space-y-4">
            <p className="text-[11px] text-[#52525B]">
              Set the quantity per line for a partial invoice or challan (defaults to what remains uninvoiced).
              Stock deducts on the invoice only — never on the sale order or challan.
            </p>
            <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
              <table className="w-full">
                <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                  <tr>
                    <th className={TH_CLS}>Description</th>
                    <th className={cn(TH_CLS, "text-right")}>Ordered</th>
                    <th className={cn(TH_CLS, "text-right")}>Invoiced</th>
                    <th className={cn(TH_CLS, "text-right")}>Delivered</th>
                    <th className={cn(TH_CLS, "text-right")}>Qty now</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F4F4F5]">
                  {itemsOf(soDetail).map((item, idx) => (
                    <tr key={item.id || idx}>
                      <td className={cn(TD_CLS, "whitespace-normal font-medium")}>
                        {String(pick(item, ["description", "name"]) || "—")}
                        {item.productId && <span className="ml-1.5 text-[10px] font-bold text-teal-700">STOCK</span>}
                      </td>
                      <td className={cn(TD_CLS, "text-right tabular-nums")}>{itemQty(item)}</td>
                      <td className={cn(TD_CLS, "text-right tabular-nums")}>{num(item.qtyInvoiced)}</td>
                      <td className={cn(TD_CLS, "text-right tabular-nums")}>{num(item.qtyDelivered)}</td>
                      <td className={cn(TD_CLS, "text-right")}>
                        <input
                          value={soQty[item.id] ?? ""}
                          onChange={(e) => setSoQty((prev) => ({ ...prev, [item.id]: e.target.value }))}
                          inputMode="decimal"
                          aria-label={`Quantity for ${String(pick(item, ["description"]) || "line")}`}
                          className={cn(INPUT_CLS, "w-20 h-8 text-right tabular-nums inline-block")}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-between text-sm font-extrabold text-[#18181B]">
              <span>Total</span>
              <span className="tabular-nums">{formatCurrency(totalOf(soDetail))}</span>
            </div>
            <div className="flex gap-2">
              <button type="button" onClick={() => printDocument(soDetail, "Sale Order", "SO")} className={GHOST_BTN}>
                <Printer className="w-3.5 h-3.5" /> Print
              </button>
              <button type="button" onClick={exportCsv} className={GHOST_BTN}>
                <Download className="w-3.5 h-3.5" /> Export CSV
              </button>
            </div>
            {Array.isArray(soDetail.invoices) && soDetail.invoices.length > 0 && (
              <p className="text-[11px] text-[#52525B]">
                Invoices: {soDetail.invoices.map((i: Row) => i.invoiceNumber).join(", ")}
              </p>
            )}
            {Array.isArray(soDetail.challans) && soDetail.challans.length > 0 && (
              <p className="text-[11px] text-[#52525B]">
                Challans: {soDetail.challans.map((c: Row) => c.challanNumber).join(", ")}
              </p>
            )}
          </div>
        )}
      </SideDrawer>

      {/* ------------------------------------------------ Return drawer */}
      <SideDrawer
        isOpen={Boolean(returnInvoice)}
        onClose={() => setReturnInvoice(null)}
        width="max-w-2xl"
        title="Return / Credit Note"
        subtitle={returnInvoice ? `${docNumberOf(returnInvoice, "INV")} · ${customerNameOf(returnInvoice)}` : ""}
        footer={
          <>
            <button type="button" onClick={() => setReturnInvoice(null)} className={GHOST_BTN}>
              Cancel
            </button>
            <button type="button" disabled={busy === "create-return"} onClick={submitReturn} className={PRIMARY_BTN}>
              {busy === "create-return" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Ban className="w-3.5 h-3.5" />}
              Post Return
            </button>
          </>
        }
      >
        {returnInvoice && (
          <div className="space-y-4">
            <p className="text-[11px] text-[#52525B]">
              Quantities are capped at what was invoiced (restock at what was deducted). Price is the invoiced rate.
              The credit note reduces the invoice balance; any excess becomes a customer advance.
            </p>
            {itemsOf(returnInvoice).length === 0 ? (
              <p className="text-xs text-amber-800 rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-3">
                This invoice has no line items, so a line return cannot be raised here. Use Accounts → Returns for a credit note.
              </p>
            ) : (
              <div className="border border-[#E4E4E7] rounded-xl overflow-hidden">
                <table className="w-full">
                  <thead className="bg-[#FAFAFA] border-b border-[#E4E4E7]">
                    <tr>
                      <th className={TH_CLS}>Description</th>
                      <th className={cn(TH_CLS, "text-right")}>Invoiced</th>
                      <th className={cn(TH_CLS, "text-right")}>Returned</th>
                      <th className={cn(TH_CLS, "text-right")}>Return qty</th>
                      <th className={TH_CLS}>Restock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F4F4F5]">
                    {itemsOf(returnInvoice).map((item, idx) => (
                      <tr key={item.id || idx}>
                        <td className={cn(TD_CLS, "whitespace-normal font-medium")}>
                          {String(pick(item, ["description", "name"]) || "—")}
                          <span className="block text-[10px] text-[#71717A]">{formatCurrency(itemRate(item))} each</span>
                        </td>
                        <td className={cn(TD_CLS, "text-right tabular-nums")}>{itemQty(item)}</td>
                        <td className={cn(TD_CLS, "text-right tabular-nums")}>{num(item.qtyReturned)}</td>
                        <td className={cn(TD_CLS, "text-right")}>
                          <input
                            value={returnQty[item.id] ?? ""}
                            onChange={(e) => setReturnQty((prev) => ({ ...prev, [item.id]: e.target.value }))}
                            inputMode="decimal"
                            placeholder="0"
                            aria-label={`Return quantity for ${String(pick(item, ["description"]) || "line")}`}
                            className={cn(INPUT_CLS, "w-20 h-8 text-right tabular-nums inline-block")}
                          />
                        </td>
                        <td className={TD_CLS}>
                          {item.productId ? (
                            <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B]">
                              <input
                                type="checkbox"
                                checked={returnRestock[item.id] !== false}
                                onChange={(e) => setReturnRestock((prev) => ({ ...prev, [item.id]: e.target.checked }))}
                              />
                              Back to stock
                            </label>
                          ) : (
                            <span className="text-[11px] text-[#A1A1AA]">Service line</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div>
              <label className={LABEL_CLS}>Reason *</label>
              <textarea
                value={returnReason}
                onChange={(e) => setReturnReason(e.target.value)}
                rows={2}
                placeholder="Damaged, wrong item, customer changed mind…"
                className={cn(INPUT_CLS, "h-auto py-2.5 resize-none")}
              />
            </div>
            {returnError && (
              <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
                <AlertCircle className="w-3.5 h-3.5" /> {returnError}
              </p>
            )}
          </div>
        )}
      </SideDrawer>

      {/* ------------------------------------------------ Challan drawer */}
      <SideDrawer
        isOpen={challanOpen}
        onClose={() => setChallanOpen(false)}
        title="New Delivery Challan"
        subtitle="Raised from an estimate, BOQ or quotation — invoice from the challan after delivery"
        footer={
          <>
            <button type="button" onClick={() => setChallanOpen(false)} className={GHOST_BTN}>
              Cancel
            </button>
            <button type="button" disabled={busy === "create-challan"} onClick={submitChallan} className={PRIMARY_BTN}>
              {busy === "create-challan" ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PackageCheck className="w-3.5 h-3.5" />}
              Create Challan
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div>
            <label className={LABEL_CLS}>Against estimate / BOQ / quotation *</label>
            <SearchableSelect
              options={estimates.map((r) => ({
                value: r.id,
                label: `${docNumberOf(r, "EST")} — ${customerNameOf(r)}`,
                subLabel: `${KIND_LABEL[normKind(r)]} · ${statusLabel(normStatus(r))} · ${formatCurrency(totalOf(r))}`,
              }))}
              value={challanEstimateId}
              onChange={(value: string) => setChallanEstimateId(value || "")}
              placeholder="Search estimates…"
              clearable
            />
            {estimates.length === 0 && (
              <p className="mt-2 text-xs text-[#71717A]">
                No estimates exist yet.{" "}
                {!canCreate && (
                  <span>Creating one first needs the estimates.create permission — ask an admin, or pick an estimate once one exists.</span>
                )}
                {canCreate && (
                  <button
                    type="button"
                    className="font-bold text-[#0D7A5F] hover:underline"
                    onClick={() => {
                      setChallanOpen(false);
                      openCreate({ type: "estimate", kind: "ESTIMATE" });
                    }}
                  >
                    Create one first
                  </button>
                )}
              </p>
            )}
          </div>
          {challanEstimateId &&
            (() => {
              const source = estimates.find((r) => r.id === challanEstimateId);
              if (!source) return null;
              const items = itemsOf(source);
              return (
                <div className="rounded-xl border border-[#E4E4E7] bg-[#FAFAFA] p-3.5 text-xs space-y-1.5">
                  <p className="font-bold text-[#18181B]">
                    {customerNameOf(source)} · {formatCurrency(totalOf(source))}
                  </p>
                  {items.slice(0, 6).map((item, idx) => (
                    <p key={item.id || idx} className="flex justify-between text-[#52525B]">
                      <span className="truncate pr-3">{String(pick(item, ["description", "name"]) || "Item")}</span>
                      <span className="tabular-nums shrink-0">
                        {itemQty(item)} {String(pick(item, ["unit"]) || "unit")}
                      </span>
                    </p>
                  ))}
                  {items.length > 6 && <p className="text-[#71717A]">+ {items.length - 6} more lines</p>}
                </div>
              );
            })()}
          <div>
            <label className={LABEL_CLS}>Delivery date</label>
            <DateField value={challanDate} onChange={(e) => setChallanDate(e.target.value)} className={INPUT_CLS} />
          </div>
          <div>
            <label className={LABEL_CLS}>Notes</label>
            <textarea
              value={challanNotes}
              onChange={(e) => setChallanNotes(e.target.value)}
              rows={3}
              placeholder="Vehicle, receiver, gate pass…"
              className={cn(INPUT_CLS, "h-auto py-2.5 resize-none")}
            />
          </div>
          {challanError && (
            <p role="alert" className="flex items-center gap-1.5 text-xs font-semibold text-rose-600">
              <AlertCircle className="w-3.5 h-3.5" /> {challanError}
            </p>
          )}
          <p className="text-[11px] text-[#71717A] inline-flex items-center gap-1.5">
            <CreditCard className="w-3.5 h-3.5" /> After delivery, use “Create Invoice” on the challan row to bill it.
          </p>
        </div>
      </SideDrawer>
    </div>
  );
}
