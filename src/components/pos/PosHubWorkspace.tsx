"use client";
/**
 * AC Hub POS Flow (2026-12-16): quotation -> booking/advance/reserve ->
 * sale -> split payment -> FBR invoice -> delivery/serials/gate pass ->
 * installation job -> warranty -> returns/credit note -> recoveries ->
 * Z close/variance/deposit. Existing counter terminal stays at /pos.
 *
 * 2026-12-16 nav restructure (owner order, same as Projects): the 14 tabs
 * became expandable sidebar sections, one route per section
 * (/pos/hub/[section]). This workspace renders ONE section per page;
 * logic/data unchanged.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { POS_SECTIONS, canSeePosSection, posSectionBySlug, posSlugForTab } from "@/components/pos/posSections";
import { useRole } from "@/contexts/RoleContext";
import toast from "@/lib/toast";
import DateField from "@/components/ui/DateField";
import SearchableSelect from "@/components/ui/SearchableSelect";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { useCompanyProfile } from "@/hooks/useCompanyProfile";

const money = (n: any) => `PKR ${Number(n || 0).toLocaleString("en-PK", { maximumFractionDigits: 2 })}`;
/** Totals/balances always show paisa so a PKR 0.50 difference is visible (L12). */
const money2 = (n: any) => `PKR ${Number(n || 0).toLocaleString("en-PK", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Escape every value interpolated into a print document (stored-XSS guard, M30). */
const esc = (v: any) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
/** Fresh UUID per transaction — never derived from the payload (H5). */
const newTxKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `tx-${Date.now()}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`);
/**
 * One idempotency key per form instance: kept across retries of the same
 * submission (double-click / network retry replays), rotated after success
 * or reset so a genuinely identical repeat transaction posts as new (H5).
 */
function useTxKey() {
  const ref = useRef(newTxKey());
  return { key: () => ref.current, rotate: () => { ref.current = newTxKey(); } };
}
const dmy = (d: any) => (d ? new Date(d).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" }) : "—");
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * POST with a per-transaction UUID Idempotency-Key (H5). Callers that own a
 * form pass their stable useTxKey() key so a retry of THAT submission
 * replays; without one a fresh UUID is minted per call (still never a
 * payload hash, so an identical repeat transaction is never replayed).
 * The server wraps every flow POST in withClientIdempotency.
 */
async function api(action: string, body?: any, idemKey?: string) {
  const res = body
    ? await fetch("/api/pos/flow", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": idemKey || newTxKey() }, body: JSON.stringify({ action, ...body }) })
    : await fetch(`/api/pos/flow?action=${action}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let COMPANY_NAME = "Workman Services";
const companyName = () => esc(COMPANY_NAME);
function printDoc(title: string, html: string, refId?: string, number?: string): boolean {
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) {
    // Popup blocked: never a silent no-op (button sweep F-10), and no
    // print_log for a print that never happened (M30).
    toast.error("Allow pop-ups for this site to print this document");
    return false;
  }
  api("print_log", { document: title, refId, number }).catch(() => null);
  w.document.write(`<html><head><title>${esc(title)} ${esc(number || "")}</title><style>body{font-family:Arial,sans-serif;padding:28px;color:#111}h1{font-size:20px;margin:0}h2{font-size:14px;color:#444}table{width:100%;border-collapse:collapse;margin:14px 0}td,th{border:1px solid #ccc;padding:7px;text-align:left;font-size:13px}.r{text-align:right}.tot{font-weight:bold;background:#f3f4f6}.sig{margin-top:44px;display:flex;justify-content:space-between}.sig div{border-top:1px solid #333;padding-top:6px;width:40%}</style></head><body>${html}<script>window.print()</script></body></html>`);
  w.document.close();
  return true;
}

/** Any-of permission check for in-tab write buttons (exact API keys). */
function useCan() {
  const { hasPermission } = useRole();
  return (keys: string) => keys.split("|").some((k) => hasPermission(k));
}

/** Visible explanation wherever a write action is hidden for this role. */
function NeedPerm({ perm, action }: { perm: string; action: string }) {
  return (
    <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      Your role can view this section but cannot {action} — that needs the{" "}
      <b>{perm.split("|").join(" / ")}</b> permission. Ask an admin to grant it in Settings → Roles.
    </p>
  );
}

export default function PosHubWorkspace({ section }: { section: string }) {
  const router = useRouter();
  const { legalName } = useCompanyProfile();
  useEffect(() => { if (legalName) COMPANY_NAME = legalName; }, [legalName]);
  const { hasPermission } = useRole();
  const can = (keys: string) => keys.split("|").some((k) => hasPermission(k));
  const meta = posSectionBySlug(section);
  const tab: string = meta?.tab || "overview";
  const canViewSection = meta ? canSeePosSection(meta, hasPermission) : false;
  const canSeeRegister = canSeePosSection(POS_SECTIONS.find((s) => s.tab === "register")!, hasPermission);
  // Overview KPI cards navigate by old tab key -> section route.
  const goTab = (t: string) => router.push(`/pos/hub/${posSlugForTab(t)}`);
  const [msg, setMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");
  const [overview, setOverview] = useState<any>(null);
  const [catalog, setCatalog] = useState<any>(null);
  const [lists, setLists] = useState<Record<string, any>>({});
  // Honest loading/error state (M14): a list that is still fetching or that
  // failed must never render as "none yet" / PKR 0.
  const [loading, setLoading] = useState<Record<string, boolean>>({ overview: true, catalog: true });
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  const [loadedAt, setLoadedAt] = useState<string>("");
  const settings = overview?.settings || catalog?.settings || {};
  const locations: string[] = settings.locations || ["Head Office Warehouse", "Counter"];

  const flash = (m: string) => { setMsg(m); setErrMsg(""); };
  const fail = (e: any) => { setErrMsg(e.message || String(e)); setMsg(""); };

  const markLoad = (k: string, on: boolean, err?: string) => {
    setLoading((s) => ({ ...s, [k]: on }));
    setLoadErrors((s) => ({ ...s, [k]: err || "" }));
  };
  const loadOverview = useCallback(async () => {
    markLoad("overview", true);
    try { setOverview(await api("overview")); markLoad("overview", false); setLoadedAt(new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit" })); }
    catch (e: any) { markLoad("overview", false, e.message || String(e)); fail(e); }
  }, []); // eslint-disable-line
  const loadCatalog = useCallback(async () => {
    markLoad("catalog", true);
    try { setCatalog(await api("catalog")); markLoad("catalog", false); }
    catch (e: any) { markLoad("catalog", false, e.message || String(e)); fail(e); }
  }, []); // eslint-disable-line
  const loadList = useCallback(async (action: string) => {
    markLoad(action, true);
    try { const d = await api(action); setLists((s) => ({ ...s, [action]: d })); markLoad(action, false); }
    catch (e: any) { markLoad(action, false, e.message || String(e)); fail(e); }
  }, []); // eslint-disable-line
  // Banner from the previous section must not greet the next one (L13).
  useEffect(() => { setMsg(""); setErrMsg(""); }, [section]);
  const catalogReady = !!catalog && !loading.catalog;
  const listState = (action: string) => ({ loading: !!loading[action] && !lists[action], error: loadErrors[action] || "" });

  useEffect(() => { loadOverview(); loadCatalog(); }, [loadOverview, loadCatalog]);
  useEffect(() => {
    const map: Record<string, string> = { bookings: "bookings", deliveries: "sales", serials: "serials", warranty: "warranties", returns: "returns", recoveries: "recoveries", approvals: "approvals", reports: "reports", sale: "bookings", quotation: "quotations" };
    if (tab === "sale") loadList("quotations"); // quotation -> booking preload (F-08)
    if (map[tab]) loadList(map[tab]);
    if (tab === "deliveries" || tab === "returns" || tab === "warranty") loadList("sales");
    if (tab === "overview") loadOverview();
  }, [tab, loadList, loadOverview]);

  const products = catalog?.products || [];
  const customers = catalog?.customers || [];
  const productOptions = products.map((p: any) => ({ value: p.id, label: `${p.name} (${p.sku}) — ${money(p.unitPrice)} · avail ${p.availableQty}${p.isSerialized ? " · serial" : ""}` }));
  const customerOptions = customers.map((c: any) => ({ value: c.id, label: `${c.name} — ${c.phone}${c.creditApproved ? ` · credit ${money(c.creditLimit)}` : ""}${c.taxExempt ? " · TAX EXEMPT" : ""}` }));

  return (
    <div className="min-h-screen bg-slate-50 p-4 md:p-6">
      <div className="mx-auto max-w-[1400px]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">{meta?.label || "AC Hub POS Flow"}</h1>
            <p className="text-sm text-slate-600">AC Hub POS Flow · Quotation → booking → sale → FBR invoice → delivery serials → installation → warranty → returns → recoveries → Z close. <Link className="text-blue-700 underline" href="/pos">Counter terminal</Link></p>
          </div>
          {canSeeRegister ? (
            <Link href="/pos/hub/shift-z-close" className={`rounded-xl border px-4 py-2 text-sm font-semibold hover:underline ${overview?.session ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"}`} title={overview?.session ? "Open Shift / Z Close" : "Open a shift before selling"}>
              {loading.overview && !overview ? "Checking register shift…" : overview?.session ? `Shift open: ${overview.session.sessionNumber} · ${overview.session.cashierName} · float ${money(overview.session.openingFloat)}` : "Register closed — open shift before selling →"}
            </Link>
          ) : (
            <div className={`rounded-xl border px-4 py-2 text-sm font-semibold ${overview?.session ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"}`}>
              {loading.overview && !overview ? "Checking register shift…" : overview?.session ? `Shift open: ${overview.session.sessionNumber} · ${overview.session.cashierName} · float ${money(overview.session.openingFloat)}` : "Register closed — open shift before selling"}
            </div>
          )}
        </div>


        {msg && <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">{msg}</div>}
        {errMsg && <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">{errMsg}</div>}

        <div className="mt-4">
          {!meta ? (
            <Card title="Unknown POS section">
              <p className="text-sm text-slate-600">This POS section does not exist. <Link className="font-semibold text-blue-700 underline" href="/pos/hub/overview">Go to POS Overview</Link></p>
            </Card>
          ) : !canViewSection ? (
            <Card title="No access to this section">
              <p className="text-sm text-slate-600">
                Your role needs <b>accounts.pos</b> plus one of <b>{meta.perm.split("|").join(" / ")}</b> for {meta.label} (every POS Hub read is gated on accounts.pos).
                Ask an admin to grant it in Settings → Roles.
              </p>
            </Card>
          ) : (<>
          {tab === "overview" && <Overview data={overview} go={goTab} can={can} session={overview?.session} loading={!!loading.overview && !overview} error={loadErrors.overview} loadedAt={loadedAt} refresh={() => { loadOverview(); loadCatalog(); }} />}
          {tab === "quotation" && <QuotationTab {...{ products, productOptions, customerOptions, customers, settings, locations, flash, fail, catalogReady, quotations: lists.quotations?.quotations || [], listState: listState("quotations"), reload: () => { loadList("quotations"); loadCatalog(); }, loadCatalog }} />}
          {tab === "bookings" && <BookingsTab {...{ bookings: lists.bookings?.bookings || [], listState: listState("bookings"), flash, fail, reload: () => loadList("bookings") }} />}
          {tab === "sale" && <SaleTab {...{ products, productOptions, customerOptions, customers, settings, locations, flash, fail, catalogReady, bookings: lists.bookings?.bookings || [], quotations: lists.quotations?.quotations || [], reload: () => { loadList("bookings"); loadList("quotations"); loadCatalog(); loadOverview(); }, loadCatalog }} />}
          {tab === "deliveries" && <DeliveriesTab {...{ sales: lists.sales?.sales || [], customers, listState: listState("sales"), flash, fail, reload: () => loadList("sales") }} />}
          {tab === "serials" && <SerialsTab {...{ serials: lists.serials?.serials || [], products, locations, listState: listState("serials"), flash, fail, reload: () => { loadList("serials"); loadCatalog(); } }} />}
          {tab === "warranty" && <WarrantyTab {...{ warranties: lists.warranties?.warranties || [], sales: lists.sales?.sales || [], listState: listState("warranties"), flash, fail, reload: () => { loadList("warranties"); loadList("sales"); } }} />}
          {tab === "returns" && <ReturnsTab {...{ returns: lists.returns?.returns || [], sales: lists.sales?.sales || [], listState: listState("returns"), flash, fail, reload: () => { loadList("returns"); loadList("sales"); } }} />}
          {tab === "recoveries" && <RecoveriesTab {...{ data: lists.recoveries, listState: listState("recoveries"), flash, fail, reload: () => loadList("recoveries") }} />}
          {tab === "register" && <RegisterTab {...{ session: overview?.session, locations, flash, fail, reload: loadOverview, overviewLoading: !!loading.overview && !overview }} />}
          {tab === "approvals" && <ApprovalsTab {...{ approvals: lists.approvals?.approvals || [], listState: listState("approvals"), flash, fail, reload: () => { loadList("approvals"); loadOverview(); } }} />}
          {tab === "price" && <PriceTab {...{ products, customers, catalogReady, flash, fail, reload: loadCatalog }} />}
          {tab === "reports" && <ReportsTab {...{ data: lists.reports, listState: listState("reports"), flash, fail, reload: () => loadList("reports") }} />}
          {tab === "settings" && <SettingsTab {...{ settings, flash, fail, reload: loadOverview }} />}
          </>)}
        </div>
      </div>
    </div>
  );
}

function Card({ title, children }: any) {
  return <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"><h2 className="mb-3 text-base font-bold text-slate-900">{title}</h2>{children}</section>;
}
function Field({ label, children }: any) {
  return <label className="block text-xs font-semibold text-slate-600">{label}<div className="mt-1">{children}</div></label>;
}
const inputCls = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900";
const btnCls = "rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700 disabled:opacity-50";
const btn2Cls = "rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50";
function Table({ head, children }: any) {
  return <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr>{head.map((h: string) => <th key={h} className="border-b border-slate-200 px-2 py-2 text-left text-xs uppercase tracking-wide text-slate-500">{h}</th>)}</tr></thead><tbody>{children}</tbody></table></div>;
}
const Td = ({ children, className = "", title, colSpan }: any) => <td title={title} colSpan={colSpan} className={`border-b border-slate-100 px-2 py-2 align-top text-slate-800 ${className}`}>{children}</td>;
/** Empty-row cell spanning the whole table (L10). */
const EmptyRow = ({ cols, children }: any) => <tr><Td colSpan={cols} className="text-slate-500">{children}</Td></tr>;
/** Loading / load-error line for a list — never a fake "none yet" (M14). */
function ListState({ state, empty, children }: any) {
  if (state?.loading) return <p className="py-3 text-sm text-slate-500">Loading…</p>;
  if (state?.error) return <p className="py-3 text-sm font-semibold text-red-700">Could not load this list: {state.error}. Use Refresh / reload the page — this is not an empty list.</p>;
  if (empty) return <p className="py-3 text-sm text-slate-500">{children}</p>;
  return null;
}
/** Honest label for server-capped list windows (M19). */
const WindowNote = ({ count, cap, what }: any) => count >= cap
  ? <p className="mt-2 text-xs font-semibold text-amber-700">Showing the latest {cap} {what} (server window) — older records are not in this list. Search/filter here only covers these {cap}.</p>
  : <p className="mt-2 text-xs text-slate-500">{count} {what}.</p>;
const BADGE_TONES: Record<string, string> = {
  approved: "bg-emerald-100 text-emerald-800", delivered: "bg-emerald-100 text-emerald-800", completed: "bg-emerald-100 text-emerald-800",
  active: "bg-emerald-100 text-emerald-800", available: "bg-emerald-100 text-emerald-800", deposited: "bg-emerald-100 text-emerald-800",
  installed: "bg-emerald-100 text-emerald-800", cleared: "bg-emerald-100 text-emerald-800", converted: "bg-emerald-100 text-emerald-800",
  pending: "bg-amber-100 text-amber-800", pending_approval: "bg-amber-100 text-amber-800", pending_clearance: "bg-amber-100 text-amber-800",
  reserved: "bg-amber-100 text-amber-800", partial: "bg-amber-100 text-amber-800", partially_sold: "bg-amber-100 text-amber-800",
  sold: "bg-amber-100 text-amber-800", draft: "bg-amber-100 text-amber-800", current: "bg-emerald-100 text-emerald-800",
  "1-30": "bg-amber-100 text-amber-800", "31-60": "bg-orange-100 text-orange-800", over60: "bg-red-100 text-red-800",
  rejected: "bg-red-100 text-red-800", cancelled: "bg-red-100 text-red-800", void: "bg-red-100 text-red-800",
  damaged: "bg-red-100 text-red-800", expired: "bg-red-100 text-red-800", bounced: "bg-red-100 text-red-800",
  brand_claim: "bg-orange-100 text-orange-800", consumed: "bg-slate-100 text-slate-700", closed: "bg-slate-100 text-slate-700",
  open: "bg-emerald-100 text-emerald-800", not_required: "bg-slate-100 text-slate-700", undeposited: "bg-amber-100 text-amber-800",
};
function Badge({ v }: any) {
  const tone = BADGE_TONES[String(v || "").toLowerCase()] || "bg-slate-100 text-slate-700";
  return <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${tone}`}>{String(v || "—")}</span>;
}

/** Themed money-entry modal replacing native prompt() (audit D-10). */
function MoneyModal({ title, children, confirmLabel, busy, error, onConfirm, onCancel }: any) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label={title}
      onClick={() => { if (!busy) onCancel(); }}>
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-slate-900">{title}</h3>
        <div className="mt-4 space-y-3">{children}</div>
        {error && <p className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-800" role="alert">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button className={btn2Cls} disabled={busy} onClick={onCancel}>Cancel</button>
          <button className={btnCls} disabled={busy} onClick={onConfirm}>{busy ? "Posting…" : confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}

function Pager({ page, setPage, total, pageSize }: any) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  useEffect(() => { if (page > pages - 1) setPage(pages - 1); }, [page, pages]); // eslint-disable-line
  page = Math.min(page, pages - 1);
  if (total <= pageSize) return <div className="mt-2 text-xs text-slate-500">{total} item(s)</div>;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      <button className={btn2Cls} disabled={page <= 0} onClick={() => setPage(page - 1)}>← Prev</button>
      <span className="text-slate-600">Page {page + 1} of {pages} · showing {page * pageSize + 1}–{Math.min(total, (page + 1) * pageSize)} of {total}</span>
      <button className={btn2Cls} disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next →</button>
    </div>
  );
}

function Overview({ data, go, can, session, loading, error, loadedAt, refresh }: any) {
  const c = data?.counts || {};
  const canSeeTab = (t: string) => {
    const s = POS_SECTIONS.find((x) => x.tab === t);
    return s ? can(s.perm) : false;
  };
  const cards = [
    ["Today sales", `${money(c.todaySales)} (${c.todayCount || 0})`, "sale"],
    ["Open quotations", c.quotations ?? "—", "quotation"],
    ["Reserved bookings", c.bookings ?? "—", "bookings"],
    ["Deliveries pending", c.deliveriesPending ?? "—", "deliveries"],
    ["Pending approvals", c.pendingApprovals ?? "—", "approvals"],
    ["Returns pending approval", c.returnsPending ?? "—", "returns"],
    ["Credit outstanding", `${money(c.creditOutstanding)} (${c.creditInvoices || 0} invoices)`, "recoveries"],
    ["Active warranties", c.warranties ?? "—", "warranty"],
  ];
  if (loading) return <Card title="POS overview"><p className="text-sm text-slate-500">Loading overview…</p></Card>;
  if (error && !data) return <Card title="POS overview"><p className="text-sm font-semibold text-red-700">Could not load the overview: {error}</p><button className={`${btn2Cls} mt-3`} onClick={refresh}>Retry</button></Card>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
        <button className={btn2Cls} onClick={refresh}>↻ Refresh figures</button>
        <span>{loadedAt ? `Loaded ${loadedAt} PKT · ` : ""}Today sales = counter + AC Hub completed sales today. Credit outstanding = all open balances.</span>
      </div>
      {(can("pos.quotation") || can("pos.sale") || (!session && can("accounts.cashier_register"))) && (
        <div className="flex flex-wrap gap-2">
          {can("pos.quotation") && <Link href="/pos/hub/quotation" className={btnCls}>+ New Quotation</Link>}
          {can("pos.sale") && <Link href="/pos/hub/sale-payment" className={btnCls}>+ New Sale</Link>}
          {can("pos.quotation") && <Link href="/pos/hub/sale-payment?mode=booking" className={btn2Cls}>+ New Booking</Link>}
          {!session && can("accounts.cashier_register") && <Link href="/pos/hub/shift-z-close" className={btn2Cls}>Open Shift</Link>}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {cards.filter(([, , tab]: any) => canSeeTab(tab)).map(([label, value, tab]: any) => (
          <button key={label} onClick={() => go(tab)} className="rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm hover:border-slate-400">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</div>
            <div className="mt-1 text-xl font-bold text-slate-900">{value}</div>
          </button>
        ))}
      </div>
      <Card title="How the day runs (12 steps)">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-700">
          <li>Cashier opens shift with float (Shift / Z Close). No sale on a closed register.</li>
          <li>Salesman creates customer + quotation (CNIC/NTN); discount above his limit goes to Manager (Approvals).</li>
          <li>Booking takes advance and reserves units — reserved stock cannot be sold to someone else.</li>
          <li>Sale: each AC line with / without installation; tax inclusive or exclusive per customer.</li>
          <li>Payment cash / card / bank / cheque / split; advance adjusted; credit only approved customers within limit.</li>
          <li>FBR sales tax invoice prints with FBR number; installation is a separate service line.</li>
          <li>Warehouse delivery note scans indoor + outdoor serials, gate pass, customer/driver signature.</li>
          <li>Installation job auto-created in Jobs; Dispatcher assigns; extras billed to the customer.</li>
          <li>Warranty auto-registered from serials; complaint job shows warranty status.</li>
          <li>Returns vs original invoice, Manager approves, serial check, FBR credit note, refund by original method.</li>
          <li>Recoveries ageing current / 1–30 / 31–60 / over 60 by salesman.</li>
          <li>Z close: cash counted by denomination vs expected; variance needs Manager approval; deposit next morning.</li>
        </ol>
        <p className="mt-3 text-sm text-amber-800">FBR integration point is ready (Settings → FBR mode). Until client FBR credentials are provided, invoices carry a local sequential number or a manually entered FBR number — no fake submission.</p>
      </Card>
    </div>
  );
}

function useCart(products: any[]) {
  const [lines, setLines] = useState<any[]>([]);
  const addProduct = (id: string) => {
    const p = products.find((x) => x.id === id);
    if (!p) return;
    // Same product twice = one line with qty+1 (L7): serial/reservation
    // math is per product, duplicate lines only confuse totals.
    setLines((s) => {
      const i = s.findIndex((l) => l.productId === p.id);
      if (i >= 0) return s.map((l, j) => (j === i ? { ...l, quantity: (Number(l.quantity) || 0) + 1 } : l));
      return [...s, { productId: p.id, description: p.name, quantity: 1, unitPrice: p.unitPrice, discountAmount: 0, withInstallation: !!p.isSerialized, installationCharge: 0, isSerialized: p.isSerialized, minPrice: p.minPrice, availableQty: p.availableQty, unit: p.unit }];
    });
  };
  const addService = () => setLines((s) => [...s, { productId: null, description: "Installation kit / extra pipe (per foot)", quantity: 1, unitPrice: 0, discountAmount: 0, withInstallation: false, installationCharge: 0 }]);
  const update = (i: number, patch: any) => setLines((s) => s.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const remove = (i: number) => setLines((s) => s.filter((_, j) => j !== i));
  return { lines, setLines, addProduct, addService, update, remove };
}

function cartTotals(lines: any[], settings: any, taxInclusive: boolean, orderDiscountPercent: number, taxExempt = false) {
  // Mirror the server priceCart clamps exactly (M17): line discount capped
  // at line gross, order % pinned 0..100, install charge never negative —
  // the screen can never show a total the invoice will not match.
  const goodsGross = r2(lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0));
  const lineDiscount = r2(lines.reduce((s, l) => s + Math.min(Math.max(0, Number(l.discountAmount) || 0), Math.max(0, (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0))), 0));
  const orderPct = Math.min(100, Math.max(0, Number(orderDiscountPercent) || 0));
  const discount = r2(lineDiscount + ((goodsGross - lineDiscount) * orderPct) / 100);
  const installation = r2(lines.reduce((s, l) => s + (l.withInstallation ? Math.max(0, Number(l.installationCharge) || 0) * (Number(l.quantity) || 0) : 0), 0));
  const goodsNet = r2(goodsGross - discount);
  const gRate = Number(settings.goodsTaxRatePercent ?? 18), pRate = Number(settings.installationTaxRatePercent ?? 5);
  // Tax-exempt customer (H7): server charges zero tax and backs none out.
  const goodsTax = taxExempt ? 0 : taxInclusive ? (gRate > 0 ? r2(goodsNet - goodsNet / (1 + gRate / 100)) : 0) : r2((goodsNet * gRate) / 100);
  const praTax = taxExempt ? 0 : taxInclusive ? (pRate > 0 ? r2(installation - installation / (1 + pRate / 100)) : 0) : r2((installation * pRate) / 100);
  const total = taxExempt || taxInclusive ? r2(goodsNet + installation) : r2(goodsNet + goodsTax + installation + praTax);
  return { goodsGross, discount, lineDiscount, discountPercent: goodsGross ? r2((discount / goodsGross) * 100) : 0, installation, goodsTax, praTax, total };
}

/** Client validation mirroring buildLines/tender rules on the server. */
function cartErrors(lines: any[], orderDiscountPercent: number): string[] {
  const errs: string[] = [];
  if (!lines.length) errs.push("Add at least one line");
  if (!(Number(orderDiscountPercent) >= 0 && Number(orderDiscountPercent) <= 100)) errs.push("Order discount % must be between 0 and 100");
  for (const l of lines) {
    const name = l.description || "Line";
    const qty = Number(l.quantity);
    if (!Number.isFinite(qty) || qty <= 0) errs.push(`"${name}": quantity must be above zero`);
    if (l.isSerialized && Number.isFinite(qty) && !Number.isInteger(qty)) errs.push(`"${name}" is a serialized unit — quantity must be a whole number`);
    if (l.productId && !(Number(l.unitPrice) > 0)) errs.push(`"${name}" has no selling price (PKR 0) — set it in Price List first`);
    if (!l.productId && !String(l.description || "").trim()) errs.push("Service lines need a description");
    if (!l.productId && !(Number(l.unitPrice) > 0)) errs.push(`Service line "${name}" needs a price above zero (use a discount for a free service)`);
    if ((Number(l.discountAmount) || 0) < 0) errs.push(`"${name}": discount cannot be negative`);
    if ((Number(l.discountAmount) || 0) > qty * (Number(l.unitPrice) || 0)) errs.push(`"${name}": discount exceeds the line total`);
    if (l.withInstallation && (Number(l.installationCharge) || 0) < 0) errs.push(`"${name}": installation charge cannot be negative`);
  }
  return errs;
}

/** Tender validation mirroring the server tenderError (M18). */
function paymentsError(payments: any[]): string {
  for (const p of payments) {
    if (!(Number(p.amount) > 0)) return "Every payment row needs an amount above zero — remove empty rows";
    if ((p.method === "card" || p.method === "bank") && !String(p.reference || "").trim()) return `${p.method === "card" ? "Card" : "Bank transfer"} payment needs a reference`;
    if (p.method === "cheque" && (!String(p.reference || "").trim() || !String(p.bankName || "").trim() || !p.chequeDate)) return "Cheque payment needs cheque number, bank name and cheque date";
  }
  return "";
}

function CartEditor({ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent, taxExempt = false, readOnly = false, boundNote = "" }: any) {
  const t = cartTotals(cart.lines, settings, taxInclusive, orderDiscountPercent, taxExempt);
  const errs = cartErrors(cart.lines, orderDiscountPercent);
  return (
    <div>
      {readOnly && <p className="mb-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{boundNote || "Lines are bound to the source document and cannot be edited here — a change needs a new quotation / approval."}</p>}
      {!readOnly && (
      <div className="flex flex-wrap gap-2">
        <div className="min-w-[220px] flex-1"><SearchableSelect options={productOptions} value="" onChange={(v: string) => cart.addProduct(v)} placeholder="Search / scan product to add…" clearable /></div>
        <button className={btn2Cls} onClick={cart.addService}>+ Service line (kit / pipe / charges)</button>
      </div>
      )}
      <Table head={["Item", "Qty", "Price", "Discount", "Installation?", "Install charge", "Line total", ""]}>
        {cart.lines.map((l: any, i: number) => {
          const qty = Number(l.quantity) || 0;
          const netUnit = qty > 0 ? (Number(l.unitPrice) || 0) - Math.min(Math.max(0, Number(l.discountAmount) || 0), qty * (Number(l.unitPrice) || 0)) / qty : 0;
          const belowMin = l.productId && l.minPrice > 0 && netUnit < l.minPrice - 0.001;
          const overAvail = l.productId && l.availableQty != null && qty > Number(l.availableQty);
          return (
          <tr key={i}>
            <Td><div className="font-medium">{l.description}</div>
              {l.productId && <div className="text-xs text-slate-500">avail {l.availableQty} {l.unit || ""}{l.minPrice > 0 ? ` · min ${money(l.minPrice)}` : ""}{l.isSerialized ? " · serial unit" : ""}</div>}
              {!l.productId && !readOnly && <input className={inputCls} value={l.description} onChange={(e) => cart.update(i, { description: e.target.value })} />}
              {l.productId && !(l.unitPrice > 0) && <div className="text-xs font-semibold text-red-600">PKR 0 — unsellable, set price list</div>}
              {belowMin && <div className="text-xs font-semibold text-amber-700">Net {money(netUnit)} is below minimum {money(l.minPrice)} — Manager approval required</div>}
              {overAvail && <div className="text-xs font-semibold text-amber-700">Qty above available ({l.availableQty}) — sale will be rejected / booking needs open-PO shortfall</div>}
            </Td>
            <Td><input type="number" min="0" step={l.isSerialized ? "1" : "any"} disabled={readOnly} className="w-20 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={l.quantity} onChange={(e) => cart.update(i, { quantity: e.target.value === "" ? "" : Number(e.target.value) })} /></Td>
            <Td>{l.productId
              // Catalog price is authoritative on the server (H3): showing an
              // editable price that is silently ignored misstates the total.
              // Negotiation happens through Discount, under the approval gate.
              ? <div className="w-28 px-2 py-1 font-semibold" title="Price List price — negotiate via Discount">{money(l.unitPrice)}</div>
              : <input type="number" min="0" step="any" disabled={readOnly} className="w-28 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={l.unitPrice} onChange={(e) => cart.update(i, { unitPrice: e.target.value === "" ? "" : Number(e.target.value) })} />}</Td>
            <Td><input type="number" min="0" step="any" disabled={readOnly} className="w-24 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={l.discountAmount} onChange={(e) => cart.update(i, { discountAmount: e.target.value === "" ? "" : Number(e.target.value) })} /></Td>
            <Td><label className="flex items-center gap-1 text-sm"><input type="checkbox" disabled={readOnly} checked={!!l.withInstallation} onChange={(e) => cart.update(i, { withInstallation: e.target.checked })} /> With install</label></Td>
            <Td><input type="number" min="0" step="any" disabled={readOnly || !l.withInstallation} className="w-28 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={l.installationCharge} onChange={(e) => cart.update(i, { installationCharge: e.target.value === "" ? "" : Number(e.target.value) })} /></Td>
            <Td className="font-semibold">{money2(Math.max(0, qty * (Number(l.unitPrice) || 0) - Math.min(Math.max(0, Number(l.discountAmount) || 0), qty * (Number(l.unitPrice) || 0))) + (l.withInstallation ? Math.max(0, Number(l.installationCharge) || 0) * qty : 0))}</Td>
            <Td>{!readOnly && <button className="text-red-600" onClick={() => cart.remove(i)}>Remove</button>}</Td>
          </tr>
          );
        })}
        {!cart.lines.length && <EmptyRow cols={8}>No lines yet — search a product above.</EmptyRow>}
      </Table>
      {errs.length > 0 && cart.lines.length > 0 && <div className="mt-2 rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm font-semibold text-red-800">{errs.map((e) => <div key={e}>{e}</div>)}</div>}
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <Field label="Order discount %"><input type="number" min="0" max="100" step="any" disabled={readOnly} className="w-28 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={orderDiscountPercent} onChange={(e) => setOrderDiscountPercent(e.target.value === "" ? "" : Number(e.target.value))} /></Field>
        <div className="text-right text-sm text-slate-700">
          <div>Goods {money(t.goodsGross)} · Discount {money(t.discount)} ({t.discountPercent}%) · Installation {money(t.installation)}</div>
          {taxExempt
            ? <div className="font-semibold text-emerald-700">Tax exempt customer — no sales tax / PRA tax charged</div>
            : <div>Sales tax {money(t.goodsTax)} · PRA services tax {money(t.praTax)} {taxInclusive ? "(included in price)" : "(added)"}</div>}
          <div className="text-lg font-bold text-slate-900">Total {money2(t.total)}</div>
          {t.discountPercent > Number(settings.salesmanDiscountLimitPercent ?? 5) && <div className="font-semibold text-amber-700">Discount above salesman limit {settings.salesmanDiscountLimitPercent}% — Manager approval required</div>}
        </div>
      </div>
    </div>
  );
}

function CustomerPicker({ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog, locked = false }: any) {
  const can = useCan();
  const canCreateCustomer = can("pos.quotation|pos.sale|jobs.create_customer");
  const [showNew, setShowNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const tx = useTxKey();
  const emptyForm = { name: "", phone: "", addressText: "", cnic: "", ntnNumber: "", taxInclusive: false };
  const [form, setForm] = useState<any>(emptyForm);
  const customer = customers.find((c: any) => c.id === customerId);
  return (
    <div>
      <div className="flex gap-2">
        <div className="flex-1">{locked
          ? <div className="rounded-lg border border-slate-200 bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800">{customer ? `${customer.name} — ${customer.phone}` : "Bound customer"}</div>
          : <SearchableSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder="Search customer (name / phone)…" clearable />}</div>
        {canCreateCustomer && !locked && <button className={btn2Cls} onClick={() => setShowNew(!showNew)}>New customer</button>}
      </div>
      {customer && <div className="mt-2 text-sm text-slate-600">{customer.name} · {customer.phone} · {customer.addressText}{customer.cnic ? ` · CNIC ${customer.cnic}` : ""}{customer.ntnNumber ? ` · NTN ${customer.ntnNumber}` : ""}{customer.creditApproved ? ` · Credit approved ${money(customer.creditLimit)} / ${customer.creditTermsDays} days` : " · No credit"}{customer.taxInclusive ? " · Tax-inclusive prices" : ""}{customer.taxExempt ? " · TAX EXEMPT (no tax charged)" : ""}</div>}
      {showNew && canCreateCustomer && !locked && (
        <div className="mt-3 grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 md:grid-cols-3">
          {[["name", "Name *"], ["phone", "Phone *"], ["addressText", "Address"], ["cnic", "CNIC (tax invoice)"], ["ntnNumber", "NTN"]].map(([k, label]) => (
            <Field key={k} label={label}><input className={inputCls} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} /></Field>
          ))}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.taxInclusive} onChange={(e) => setForm({ ...form, taxInclusive: e.target.checked })} /> Prices tax-inclusive</label>
          <button className={btnCls} disabled={busy} onClick={async () => {
            const name = String(form.name || "").trim();
            const phone = String(form.phone || "").trim();
            const cnic = String(form.cnic || "").trim();
            if (!name || !phone) return fail(new Error("Customer name and phone are required"));
            if (phone.replace(/\D/g, "").length < 10) return fail(new Error("Enter a valid phone number (at least 10 digits)"));
            if (cnic && !/^\d{5}-?\d{7}-?\d$/.test(cnic)) return fail(new Error("CNIC must be 13 digits (#####-#######-#)"));
            setBusy(true);
            try { const d = await api("upsert_customer", { ...form, name, phone, cnic }, tx.key()); tx.rotate(); flash(`Customer ${d.customer.name} created`); setShowNew(false); setForm(emptyForm); await loadCatalog(); setCustomerId(d.customer.id); }
            catch (e) { fail(e); } finally { setBusy(false); }
          }}>{busy ? "Creating…" : "Create customer"}</button>
        </div>
      )}
    </div>
  );
}

function QuotationTab({ products, productOptions, customerOptions, customers, settings, locations, flash, fail, quotations, reload, loadCatalog, catalogReady, listState }: any) {
  const can = useCan();
  const canCreate = can("pos.quotation");
  const cart = useCart(products);
  const [customerId, setCustomerId] = useState("");
  const [branch, setBranch] = useState(locations[0] || "");
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [orderDiscountPercent, setOrderDiscountPercent] = useState<any>(0);
  const [validUntil, setValidUntil] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const tx = useTxKey();
  const customer = customers.find((c: any) => c.id === customerId);
  useEffect(() => { if (customer) setTaxInclusive(!!customer.taxInclusive); }, [customerId]); // eslint-disable-line
  // Branch must exist in the loaded locations (M16); tax default from settings (M29).
  useEffect(() => { if (locations.length && !locations.includes(branch)) setBranch(locations[0]); }, [locations]); // eslint-disable-line
  const taxDefaultApplied = useRef(false);
  useEffect(() => {
    if (!taxDefaultApplied.current && settings && Object.keys(settings).length) {
      taxDefaultApplied.current = true;
      if (!customerId) setTaxInclusive(!!settings.taxInclusiveDefault);
    }
  }, [settings]); // eslint-disable-line
  const errs = cartErrors(cart.lines, orderDiscountPercent);
  return (
    <div className="space-y-4">
      {!canCreate && <NeedPerm perm="pos.quotation" action="create quotations or convert them to bookings" />}
      {canCreate && (
      <Card title="New quotation (Salesman)">
        {!catalogReady && <p className="mb-3 text-sm font-semibold text-amber-700">Loading catalog & settings… totals and submit unlock once loaded.</p>}
        <div className="grid gap-3 md:grid-cols-3">
          <div className="md:col-span-2"><Field label="Customer"><CustomerPicker {...{ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog }} /></Field></div>
          <Field label="Branch / location"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          <Field label="Valid until (DD/MM/YYYY)"><DateField value={validUntil} onChange={(e: any) => setValidUntil(e.target.value)} className={inputCls} /></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} /> Tax-inclusive prices</label>
          <Field label="Notes"><input className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        </div>
        <div className="mt-4"><CartEditor {...{ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent, taxExempt: !!customer?.taxExempt }} /></div>
        <button className={`${btnCls} mt-4`} disabled={busy || !catalogReady} onClick={async () => {
          if (!customerId) return fail(new Error("Select a customer for the quotation"));
          if (errs.length) return fail(new Error(errs[0]));
          if (validUntil && new Date(validUntil) < new Date(new Date().toDateString())) return fail(new Error("Valid-until date is in the past"));
          setBusy(true);
          try {
            const d = await api("create_quotation", { customerId, branch, taxInclusive, orderDiscountPercent: Number(orderDiscountPercent) || 0, validUntil: validUntil || null, notes, items: cart.lines }, tx.key());
            tx.rotate();
            flash(`Quotation ${d.quotation.quotationNumber} ${d.needsApproval ? "sent to Manager for approval" : "approved"} — ${money(d.quotation.totalAmount)}`);
            // Full reset (H6): next quotation must not inherit this customer/notes/discount.
            cart.setLines([]); setCustomerId(""); setNotes(""); setValidUntil(""); setOrderDiscountPercent(0); setTaxInclusive(!!settings.taxInclusiveDefault);
            reload();
          } catch (e) { fail(e); } finally { setBusy(false); }
        }}>{busy ? "Creating…" : "Create quotation"}</button>
      </Card>
      )}
      <Card title="Quotations">
        <ListState state={listState} empty={!quotations.length}>No quotations yet{canCreate ? " — create one above." : "."}</ListState>
        {!!quotations.length && <>
        <Table head={["Number", "Customer", "Salesman", "Total", "Discount", "Status", "Valid until", ""]}>
          {quotations.map((q: any) => (
            <tr key={q.id}><Td className="font-semibold">{q.quotationNumber}</Td><Td>{q.customerName}</Td><Td>{q.salesmanName}</Td><Td>{money(q.totalAmount)}</Td><Td>{money(q.discountAmount)} ({q.discountPercent}%)</Td><Td><Badge v={q.status} /></Td><Td>{dmy(q.validUntil)}</Td>
              <Td><button className={btn2Cls} onClick={() => printDoc("Quotation", `<h1>${companyName()} — Quotation</h1><h2>${esc(q.quotationNumber)} · ${dmy(q.createdAt)} · ${esc(q.branch || "")}</h2><p>Customer: ${esc(q.customerName)}<br/>Salesman: ${esc(q.salesmanName || "")}${q.validUntil ? `<br/>Valid until: ${dmy(q.validUntil)}` : ""}</p><table><tr><th>Item</th><th>Qty</th><th>Price</th><th>Discount</th><th>Install</th><th class="r">Line total</th></tr>${q.items.map((i: any) => `<tr><td>${esc(i.description)}</td><td>${i.quantity}</td><td class="r">${money(i.unitPrice)}</td><td class="r">${money(i.discountAmount)}</td><td>${i.withInstallation ? `With installation ${money((Number(i.installationCharge) || 0) * i.quantity)}` : "Without installation"}</td><td class="r">${money(i.quantity * i.unitPrice - (Number(i.discountAmount) || 0) + (i.withInstallation ? (Number(i.installationCharge) || 0) * i.quantity : 0))}</td></tr>`).join("")}</table><p>Discount ${money(q.discountAmount)} · Tax ${money(q.taxAmount)} · <b>Total ${money(q.totalAmount)}</b></p>${q.notes ? `<p>Notes: ${esc(q.notes)}</p>` : ""}`, q.id, q.quotationNumber)}>Print</button>{canCreate && q.status === "approved" && <>{" "}<Link className={btnCls} href={`/pos/hub/sale-payment?mode=booking&quotationId=${encodeURIComponent(q.id)}`}>Convert to Booking</Link></>}</Td></tr>
          ))}
        </Table>
        <WindowNote count={quotations.length} cap={100} what="quotations" />
        </>}
      </Card>
    </div>
  );
}

function BookingsTab({ bookings, flash, fail, reload, listState }: any) {
  const can = useCan();
  const canCreate = can("pos.quotation");
  const canCancel = can("pos.quotation|pos.approve");
  const [cancelTarget, setCancelTarget] = useState<any>(null);
  const [cancelling, setCancelling] = useState(false);
  const cancelTx = useTxKey();
  return (
    <Card title="Bookings & reserved stock (advance adjusted on invoice)">
      <ConfirmDialog
        open={!!cancelTarget}
        danger
        busy={cancelling}
        title={cancelTarget ? `Cancel booking ${cancelTarget.bookingNumber}?` : ""}
        message="Reserved units are released. Any advance refunds by the original payment method (Manager approval if an advance was paid)."
        confirmLabel="Cancel booking"
        cancelLabel="Keep booking"
        onCancel={() => setCancelTarget(null)}
        onConfirm={async () => {
          if (!cancelTarget || cancelling) return;
          setCancelling(true);
          try {
            await api("cancel_booking", { bookingId: cancelTarget.id }, cancelTx.key());
            cancelTx.rotate();
            flash(`Booking ${cancelTarget.bookingNumber} cancelled, reserved units released`);
            setCancelTarget(null);
            reload();
          } catch (e) { fail(e); } finally { setCancelling(false); }
        }}
      />
      <div className="mb-3 flex flex-wrap items-center gap-3">
        {canCreate ? (
          <>
            <Link href="/pos/hub/sale-payment?mode=booking" className={btnCls}>+ New Booking</Link>
            <Link href="/pos/hub/quotation" className={btn2Cls}>Convert an approved quotation</Link>
          </>
        ) : (
          <span className="text-sm text-slate-600">Creating or converting a booking needs the <b>pos.quotation</b> permission.</span>
        )}
        <span className="text-sm text-slate-600">Reserved units cannot be sold to another customer. To sell against a booking (advance adjusts on the invoice), open Sale &amp; Payment and pull the booking, or use Sell on the row.</span>
      </div>
      <ListState state={listState} empty={!bookings.length}>No bookings yet.</ListState>
      {!!bookings.length && <>
      <Table head={["Booking", "Customer", "Salesman", "Total", "Advance paid", "Advance left", "Status", "Delivery", "Items", ""]}>
        {bookings.map((b: any) => (
          <tr key={b.id}><Td className="font-semibold">{b.bookingNumber}</Td><Td>{b.customerName}</Td><Td>{b.salesmanName}</Td><Td>{money(b.totalAmount)}</Td><Td>{money(b.advancePaid)}</Td><Td>{money(Math.max(0, (Number(b.advancePaid) || 0) - (Number(b.advanceAdjusted) || 0)))}</Td><Td><Badge v={b.status} /></Td><Td>{dmy(b.deliveryDate)}</Td>
            <Td>{b.items.map((i: any) => `${i.description} x${i.quantity} (reserved ${i.reservedQty}, sold ${i.soldQty}, left ${Math.max(0, i.quantity - i.soldQty)})`).join("; ")}</Td>
            <Td><div className="flex gap-2">
              {["reserved", "partially_sold"].includes(b.status) && <Link className={btn2Cls} href={`/pos/hub/sale-payment?bookingId=${encodeURIComponent(b.id)}`}>Sell</Link>}
              {canCancel && ["reserved", "partially_sold"].includes(b.status) && <button className={btn2Cls} onClick={() => { cancelTx.rotate(); setCancelTarget(b); }}>Cancel</button>}
            </div></Td></tr>
        ))}
      </Table>
      <WindowNote count={bookings.length} cap={100} what="bookings" />
      </>}
    </Card>
  );
}

function PaymentsEditor({ payments, setPayments, label }: any) {
  const update = (i: number, patch: any) => setPayments(payments.map((p: any, j: number) => (j === i ? { ...p, ...patch } : p)));
  return (
    <div>
      <div className="mb-2 text-sm font-bold text-slate-800">{label}</div>
      {payments.map((p: any, i: number) => (
        <div key={i} className="mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-6">
          <SearchableSelect options={["cash", "card", "bank", "cheque"]} value={p.method} onChange={(v: string) => update(i, { method: v })} />
          <input type="number" min="0" step="any" placeholder="Amount *" className={inputCls} value={p.amount} onChange={(e) => update(i, { amount: Number(e.target.value) })} />
          <input placeholder={p.method === "cheque" ? "Cheque no. *" : p.method === "bank" ? "Transfer reference *" : p.method === "card" ? "Card ref / last 4 *" : "Reference"} className={inputCls} value={p.reference || ""} onChange={(e) => update(i, { reference: e.target.value })} />
          <input placeholder={p.method === "cheque" ? "Bank name *" : "Bank name"} className={inputCls} value={p.bankName || ""} onChange={(e) => update(i, { bankName: e.target.value })} />
          {p.method === "cheque" ? <DateField value={p.chequeDate || ""} onChange={(e: any) => update(i, { chequeDate: e.target.value })} className={inputCls} /> : <span />}
          <button className="text-left text-red-600" onClick={() => setPayments(payments.filter((_: any, j: number) => j !== i))}>Remove</button>
        </div>
      ))}
      <button className={btn2Cls} onClick={() => setPayments([...payments, { method: "cash", amount: 0, reference: "", bankName: "" }])}>+ Add split payment</button>
      <span className="ml-3 text-sm font-semibold">Paid now: {money2(payments.reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0))}</span>{!payments.length && <span className="ml-3 text-sm font-semibold text-amber-700">No payment rows — full amount stays as credit balance</span>}
    </div>
  );
}

function invoiceHtml(sale: any, customer: any) {
  // All interpolated values escaped (M30); installation shown once as its
  // own service total, not per-line AND as a total row (double-count).
  return `<h1>${companyName()} — FBR Sales Tax Invoice</h1>
  <h2>Invoice ${esc(sale.saleNumber)} · FBR Invoice No: ${esc(sale.fbrInvoiceNumber || "— (manual entry pending)")} · ${dmy(sale.createdAt)} · ${esc(sale.branch || "")}</h2>
  <p>Customer: ${esc(sale.customerName)}${customer?.cnic ? `<br/>CNIC: ${esc(customer.cnic)}` : ""}${customer?.ntnNumber ? `<br/>NTN: ${esc(customer.ntnNumber)}` : ""}<br/>Salesman: ${esc(sale.salesmanName || "")} · Cashier: ${esc(sale.cashierName || "")}</p>
  <table><tr><th>Item</th><th>Qty</th><th>Price</th><th>Discount</th><th>Installation</th><th class="r">Line total</th></tr>
  ${sale.items.map((i: any) => `<tr><td>${esc(i.description || i.product?.name || "")}</td><td>${i.quantity}</td><td class="r">${money(i.unitPrice)}</td><td class="r">${money(i.discountAmount)}</td><td>${i.withInstallation ? "With installation" : "Without installation"}</td><td class="r">${money(i.quantity * i.unitPrice - (Number(i.discountAmount) || 0))}</td></tr>`).join("")}
  ${sale.installationTotal > 0 ? `<tr><td colspan="5">Installation service (separate service line)</td><td class="r">${money(sale.installationTotal)}</td></tr>` : ""}
  <tr><td colspan="5">Discount</td><td class="r">-${money(sale.discountAmount)}</td></tr>
  <tr><td colspan="5">Sales tax / PRA ${sale.taxInclusive ? "(inclusive)" : "(exclusive)"}</td><td class="r">${money(sale.taxAmount)}</td></tr>
  <tr class="tot"><td colspan="5">Total</td><td class="r">${money(sale.totalAmount)}</td></tr></table>
  <p>Paid ${money(sale.amountPaid)} · Balance due ${money(sale.balanceDue)}${sale.dueDate ? ` by ${dmy(sale.dueDate)}` : ""}</p>
  <p style="font-size:12px;color:#555">Customer copy. Posted invoices are not edited; corrections are by return / FBR credit note only.</p>`;
}

function SaleTab({ products, productOptions, customerOptions, customers, settings, locations, flash, fail, bookings, quotations = [], reload, loadCatalog, catalogReady }: any) {
  const can = useCan();
  const canSale = can("pos.sale");
  const canBooking = can("pos.quotation");
  const cart = useCart(products);
  // Initial mode from permissions only (no window in a state initializer —
  // hydration-safe, L6); deep-link params apply in an effect below.
  const [mode, setMode] = useState<"sale" | "booking">(canSale ? "sale" : "booking");
  const [deepLinkApplied, setDeepLinkApplied] = useState(false);
  const [customerId, setCustomerId] = useState("");
  const [branch, setBranch] = useState(locations[0] || "");
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [orderDiscountPercent, setOrderDiscountPercent] = useState<any>(0);
  const emptyPayments = () => [{ method: "cash", amount: 0, reference: "", bankName: "" }];
  const [payments, setPayments] = useState<any[]>(emptyPayments());
  const [bookingId, setBookingId] = useState("");
  const [quotationId, setQuotationId] = useState("");
  const [boundQuotation, setBoundQuotation] = useState<any>(null);
  const [boundBooking, setBoundBooking] = useState<any>(null);
  const [deliveryDate, setDeliveryDate] = useState("");
  const [allowShortfall, setAllowShortfall] = useState(false);
  const [managerOverride, setManagerOverride] = useState(false);
  const [approvalId, setApprovalId] = useState("");
  const [fbrInvoiceNumber, setFbrInvoiceNumber] = useState("");
  const [lastSale, setLastSale] = useState<any>(null); // {sale, customer} snapshot for print (H6)
  const [busy, setBusy] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const tx = useTxKey();
  const customer = customers.find((c: any) => c.id === customerId);
  const booking = bookings.find((b: any) => b.id === bookingId);
  const bound = mode === "booking" ? boundQuotation : boundBooking;
  // Customer tax flag applies only to a free cart — never clobber a bound
  // quotation/booking document's tax flag (H4).
  const suppressCustomerTax = useRef(false);
  useEffect(() => {
    if (suppressCustomerTax.current) { suppressCustomerTax.current = false; return; }
    if (customer && !bound) setTaxInclusive(!!customer.taxInclusive);
  }, [customerId]); // eslint-disable-line
  useEffect(() => { if (locations.length && !locations.includes(branch)) setBranch(locations[0]); }, [locations]); // eslint-disable-line
  const taxDefaultApplied = useRef(false);
  useEffect(() => {
    if (!taxDefaultApplied.current && settings && Object.keys(settings).length) {
      taxDefaultApplied.current = true;
      if (!customerId && !bound) setTaxInclusive(!!settings.taxInclusiveDefault);
    }
  }, [settings]); // eslint-disable-line
  const t = cartTotals(cart.lines, settings, taxInclusive, orderDiscountPercent, !!customer?.taxExempt);
  const paidNow = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const advanceAvailable = booking ? r2(booking.advancePaid - booking.advanceAdjusted) : 0;
  const balance = r2(t.total - paidNow - Math.min(advanceAvailable, t.total));
  const errs = cartErrors(cart.lines, orderDiscountPercent);

  /** Order % that reproduces a source document's total discount exactly,
   *  the same derivation the server uses on conversion (H4). */
  const sourceOrderPct = (doc: any, items: any[]) => {
    const lineDisc = items.reduce((sum: number, i: any) => sum + (Number(i.discountAmount) || 0), 0);
    const gross = items.reduce((sum: number, i: any) => sum + i.quantity * i.unitPrice, 0);
    const orderDisc = Math.max(0, (Number(doc.discountAmount) || 0) - lineDisc);
    return gross - lineDisc > 0 ? r2((orderDisc / (gross - lineDisc)) * 10000) / 100 : 0;
  };
  const toCartLines = (items: any[]) => items.map((i: any) => {
    const p = products.find((x: any) => x.id === i.productId);
    return { productId: i.productId || null, description: i.description, quantity: i.quantity, unitPrice: i.unitPrice, discountAmount: i.discountAmount || 0, withInstallation: i.withInstallation, installationCharge: i.installationCharge || 0, isSerialized: p?.isSerialized, minPrice: p?.minPrice, availableQty: p?.availableQty, unit: p?.unit };
  });

  const resetForm = (keepMode = true) => {
    cart.setLines([]); setPayments(emptyPayments());
    setBookingId(""); setQuotationId(""); setBoundQuotation(null); setBoundBooking(null);
    setCustomerId(""); setOrderDiscountPercent(0); setDeliveryDate(""); setAllowShortfall(false);
    setManagerOverride(false); setApprovalId(""); setFbrInvoiceNumber("");
    setTaxInclusive(!!settings.taxInclusiveDefault);
    tx.rotate();
    if (!keepMode) setMode(canSale ? "sale" : "booking");
  };

  const loadBooking = (id: string) => {
    if (!id) { resetForm(); return; }
    const b = bookings.find((x: any) => x.id === id);
    setBookingId(id);
    if (!b) return;
    const remaining = b.items.filter((i: any) => i.quantity > i.soldQty).map((i: any) => ({ ...i, quantity: i.quantity - i.soldQty, discountAmount: r2((Number(i.discountAmount) || 0) * ((i.quantity - i.soldQty) / i.quantity)) }));
    suppressCustomerTax.current = true;
    setBoundBooking(b); setBoundQuotation(null); setQuotationId("");
    setCustomerId(b.customerId); if (b.branch) setBranch(b.branch); setTaxInclusive(!!b.taxInclusive);
    setOrderDiscountPercent(sourceOrderPct(b, remaining));
    cart.setLines(toCartLines(remaining));
    flash(`Booking ${b.bookingNumber} loaded — lines/customer/tax are bound to the booking; advance ${money(Math.max(0, b.advancePaid - b.advanceAdjusted))} will adjust on this invoice`);
  };

  // Preload customer + lines from an approved quotation (F-08), bound
  // read-only exactly as the server binds conversion (H4).
  const loadQuotation = (q: any) => {
    if (!q) return false;
    if (q.status !== "approved") { fail(new Error(`Quotation ${q.quotationNumber} is ${q.status} — Manager approval is required before booking`)); return true; }
    setMode("booking");
    setQuotationId(q.id);
    setBoundQuotation(q); setBoundBooking(null); setBookingId("");
    suppressCustomerTax.current = true;
    if (q.customerId) setCustomerId(q.customerId);
    if (q.branch) setBranch(q.branch);
    setTaxInclusive(!!q.taxInclusive);
    setOrderDiscountPercent(sourceOrderPct(q, q.items || []));
    cart.setLines(toCartLines(q.items || []));
    flash(`Quotation ${q.quotationNumber} loaded — customer, lines and tax are bound to the quotation (total ${money(q.totalAmount)})`);
    return true;
  };
  useEffect(() => {
    if (deepLinkApplied) return;
    try {
      const p = new URLSearchParams(window.location.search);
      const qid = p.get("quotationId");
      const bid = p.get("bookingId");
      if (p.get("mode") === "booking" && canBooking) setMode("booking");
      if (qid) {
        if (!canBooking) { setDeepLinkApplied(true); return; }
        const q = quotations.find((x: any) => x.id === qid || x.quotationNumber === qid);
        if (q && products.length) { loadQuotation(q); setDeepLinkApplied(true); }
        else if (quotations.length && products.length) { fail(new Error("Quotation from the link was not found in the latest 100 — load it by number below")); setDeepLinkApplied(true); }
        return;
      }
      if (bid) {
        const b = bookings.find((x: any) => x.id === bid || x.bookingNumber === bid);
        if (b && products.length) { setMode("sale"); loadBooking(b.id); setDeepLinkApplied(true); }
        else if (bookings.length && products.length) { fail(new Error("Booking from the link was not found in the latest 100 — pull it from the booking picker")); setDeepLinkApplied(true); }
        return;
      }
      setDeepLinkApplied(true);
    } catch { setDeepLinkApplied(true); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quotations, bookings, products, deepLinkApplied, canBooking]);

  const submit = async () => {
    if (busy) return;
    // Typed quotation number that was never loaded: resolve + load for
    // review instead of submitting it as a raw ID against a stale cart (L6).
    if (mode === "booking" && quotationId.trim() && !boundQuotation) {
      const q = quotations.find((x: any) => x.id === quotationId.trim() || x.quotationNumber === quotationId.trim());
      if (!q) return fail(new Error("Quotation not found — check the number, or convert it from the Quotation section"));
      loadQuotation(q);
      return;
    }
    if (errs.length) return fail(new Error(errs[0]));
    const activePayments = payments.filter((p) => Number(p.amount) !== 0);
    const payErr = paymentsError(activePayments);
    if (payErr) return fail(new Error(payErr));
    if (mode === "booking") {
      if (!customerId) return fail(new Error("Select a customer for the booking"));
      if (paidNow > t.total + 0.01) return fail(new Error(`Advance ${money(paidNow)} exceeds booking total ${money(t.total)}`));
    } else {
      if (balance < -0.01) return fail(new Error(`Payments exceed the invoice total by ${money(-balance)} — reduce a payment row (change is not given on split/card/bank)`));
      if (balance > 0.01 && !customerId) return fail(new Error("Credit/balance sale needs a registered customer — select one or collect the full amount"));
      if (balance > 0.01 && customer && !customer.creditApproved && !managerOverride && !approvalId.trim())
        return fail(new Error(`${customer.name} is not an approved credit customer — collect ${money(balance)} now, or get a Manager credit approval for this customer and amount`));
      if (fbrInvoiceNumber.trim() && settings.fbrMode !== "manual") return fail(new Error("FBR invoice number is system-generated in the current FBR mode — clear the manual number"));
    }
    setBusy(true);
    try {
      if (mode === "booking") {
        const d = await api("create_booking", { customerId, quotationId: boundQuotation?.id || null, branch, taxInclusive, orderDiscountPercent: Number(orderDiscountPercent) || 0, deliveryDate: deliveryDate || null, allowShortfall, items: cart.lines, advances: activePayments }, tx.key());
        flash(`Booking ${d.booking.bookingNumber} reserved — advance ${money(d.booking.advancePaid)} of ${money(d.booking.totalAmount)}`);
      } else {
        const d = await api("create_sale", { customerId: customerId || null, bookingId: bookingId || null, branch, taxInclusive, orderDiscountPercent: Number(orderDiscountPercent) || 0, items: cart.lines, payments: activePayments, managerOverride, approvalId: approvalId.trim() || null, fbrInvoiceNumber: fbrInvoiceNumber.trim() || null }, tx.key());
        // Snapshot the print customer now (H6): printing later must not
        // pick up whoever is selected for the next sale.
        setLastSale({ sale: d.sale, customer: customer ? { cnic: customer.cnic, ntnNumber: customer.ntnNumber } : null });
        flash(`Invoice ${d.sale.saleNumber} · FBR ${d.sale.fbrInvoiceNumber || "manual pending"} · ${money(d.sale.totalAmount)} · balance ${money(d.sale.balanceDue)}`);
      }
      resetForm(); // full reset incl. booking/approval/FBR/customer (H6)
      reload();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4">
      {!canSale && !canBooking && <NeedPerm perm="pos.sale|pos.quotation" action="create sales or bookings" />}
      {mode === "sale" && !canSale && <NeedPerm perm="pos.sale" action="complete a sale" />}
      {mode === "booking" && !canBooking && <NeedPerm perm="pos.quotation" action="create a booking" />}
      <Card title={mode === "sale" ? "Sale & payment (Cashier / Salesman)" : "Booking — advance + reserve units"}>
        {!catalogReady && <p className="mb-3 text-sm font-semibold text-amber-700">Loading catalog & settings… totals and submit unlock once loaded.</p>}
        <div className="mb-3 flex gap-2">
          {canSale && <button className={mode === "sale" ? btnCls : btn2Cls} onClick={() => { setMode("sale"); if (boundQuotation) resetForm(); }}>Sale / Invoice</button>}
          {canBooking && <button className={mode === "booking" ? btnCls : btn2Cls} onClick={() => { setMode("booking"); if (boundBooking) resetForm(); }}>Booking (advance + reserve)</button>}
          {bound && <button className={btn2Cls} onClick={() => resetForm()}>Clear bound {mode === "booking" ? "quotation" : "booking"} & start fresh</button>}
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          <div className="md:col-span-2"><Field label="Customer"><CustomerPicker {...{ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog, locked: !!bound }} /></Field></div>
          <Field label="Branch / location"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          {mode === "sale" && <Field label="Pull booking (optional)"><SearchableSelect options={bookings.filter((b: any) => ["reserved", "partially_sold"].includes(b.status)).map((b: any) => ({ value: b.id, label: `${b.bookingNumber} — ${b.customerName} · advance ${money(b.advancePaid - b.advanceAdjusted)}` }))} value={bookingId} onChange={loadBooking} placeholder="Walk-in sale" clearable /></Field>}
          {mode === "booking" && <>
            <Field label="Approved quotation no. / ID (optional)"><div className="flex gap-2"><input className={inputCls} value={boundQuotation ? boundQuotation.quotationNumber : quotationId} disabled={!!boundQuotation} onChange={(e) => setQuotationId(e.target.value)} placeholder="Quotation no. / ID" /><button type="button" className={btn2Cls} disabled={!!boundQuotation} onClick={() => {
              const q = quotations.find((x: any) => x.id === quotationId.trim() || x.quotationNumber === quotationId.trim());
              if (!q) fail(new Error("Quotation not found — check the number, or convert it from the Quotation section"));
              else loadQuotation(q);
            }}>Load</button></div></Field>
            <Field label="Expected delivery (DD/MM/YYYY)"><DateField value={deliveryDate} onChange={(e: any) => setDeliveryDate(e.target.value)} className={inputCls} /></Field>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={allowShortfall} onChange={(e) => setAllowShortfall(e.target.checked)} /> Reserve against open PO (stock shortfall)</label>
          </>}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" disabled={!!bound} checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} /> Tax-inclusive prices{bound ? " (bound to source document)" : ""}</label>
          {mode === "sale" && <Field label="FBR invoice number (manual mode only)"><input className={inputCls} disabled={settings.fbrMode !== "manual"} value={fbrInvoiceNumber} onChange={(e) => setFbrInvoiceNumber(e.target.value)} placeholder={settings.fbrMode === "manual" ? "Type FBR number" : "Auto local number"} /></Field>}
        </div>
        <div className="mt-4"><CartEditor {...{ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent, taxExempt: !!customer?.taxExempt, readOnly: !!bound, boundNote: bound ? `Bound to ${mode === "booking" ? `quotation ${bound.quotationNumber}` : `booking ${bound.bookingNumber}`} — customer, lines, discount and tax come from that document and cannot be edited here. A change needs a new quotation / approval.` : "" }} /></div>
        <div className="mt-4 border-t border-slate-200 pt-4">
          <PaymentsEditor payments={payments} setPayments={setPayments} label={mode === "booking" ? "Advance payment" : "Payment — cash / card / bank / cheque / split"} />
          {mode === "booking" && paidNow > t.total + 0.01 && <div className="mt-2 text-sm font-semibold text-red-700">Advance {money2(paidNow)} exceeds booking total {money2(t.total)}.</div>}
          {mode === "sale" && <div className="mt-2 text-sm text-slate-700">Booking advance to adjust: <b>{money(Math.min(advanceAvailable, t.total))}</b> · Balance after payment: <b className={balance > 0.01 ? "text-amber-700" : balance < -0.01 ? "text-red-700" : "text-emerald-700"}>{money2(balance)}</b>{balance > 0.01 ? " (credit — approved customers within limit only)" : balance < -0.01 ? " (overpaid — reduce a payment row)" : ""}</div>}
        </div>
        {mode === "sale" && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            {can("pos.approve") && <label className="flex items-center gap-2"><input type="checkbox" checked={managerOverride} onChange={(e) => setManagerOverride(e.target.checked)} /> Manager override (discount / below-min / credit)</label>}
            <input className="w-72 rounded-lg border border-slate-300 px-2 py-1" placeholder="Approved approval ID (from Approvals)" value={approvalId} onChange={(e) => setApprovalId(e.target.value)} />
            <button className={btn2Cls} disabled={approvalBusy} onClick={async () => {
              if (approvalBusy) return;
              setApprovalBusy(true);
              try {
                const d = await api("request_approval", { type: balance > 0 ? "credit" : "discount", customerId: customerId || null, refNumber: customer?.name || "Walk-in", amount: balance > 0 ? Math.max(balance, t.discount) : t.discount, percent: t.discountPercent, reason: `Sale draft total ${money(t.total)}, discount ${t.discountPercent}%, credit balance ${money(Math.max(0, balance))}` });
                flash(`Approval requested: ${d.approval.id} — Manager approves in Approvals tab, then paste the ID here`);
                setApprovalId(d.approval.id);
              } catch (e) { fail(e); } finally { setApprovalBusy(false); }
            }}>{approvalBusy ? "Requesting…" : "Request Manager approval"}</button>
          </div>
        )}
        {((mode === "booking" && canBooking) || (mode === "sale" && canSale)) && (
        <button className={`${btnCls} mt-4`} disabled={busy || !catalogReady} onClick={submit}>{busy ? "Posting…" : mode === "booking" ? "Create booking + take advance" : "Complete sale & post invoice"}</button>
        )}
        {lastSale && <button className={`${btn2Cls} ml-2`} onClick={() => printDoc("FBR Invoice", invoiceHtml(lastSale.sale, lastSale.customer), lastSale.sale.id, lastSale.sale.saleNumber)}>Print FBR invoice {lastSale.sale.saleNumber}</button>}
      </Card>
    </div>
  );
}

function DeliveriesTab({ sales, customers = [], flash, fail, reload, listState }: any) {
  const can = useCan();
  const canDeliver = can("pos.delivery");
  const [saleId, setSaleId] = useState("");
  const [pairs, setPairs] = useState<Record<string, any[]>>({});
  const [deliverQty, setDeliverQty] = useState<Record<string, any>>({});
  const [driverName, setDriverName] = useState("");
  const [vehicleNumber, setVehicleNumber] = useState("");
  const [signatureName, setSignatureName] = useState("");
  const [lastDelivery, setLastDelivery] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [invQ, setInvQ] = useState("");
  const tx = useTxKey();
  const sale = sales.find((s: any) => s.id === saleId);
  const pending = sales.filter((s: any) => ["pending", "partial"].includes(s.deliveryStatus));
  // Remaining qty per line from delivery notes already issued (M20).
  const deliveredOf = (itemId: string) => (sale?.deliveryNotes || []).reduce((sum: number, d: any) => sum + (d.items || []).filter((i: any) => i.saleItemId === itemId).reduce((a: number, i: any) => a + (Number(i.quantity) || 0), 0), 0);
  const qtyOf = (i: any) => {
    const remaining = Math.max(0, i.quantity - deliveredOf(i.id));
    const v = deliverQty[i.id];
    return v === undefined ? remaining : Number(v);
  };
  const pickSale = (id: string) => { setSaleId(id); setPairs({}); setDeliverQty({}); tx.rotate(); };
  const shownSales = sales.filter((x: any) => !invQ || `${x.saleNumber} ${x.customerName} ${x.fbrInvoiceNumber || ""}`.toLowerCase().includes(invQ.toLowerCase()));
  return (
    <div className="space-y-4">
      {!canDeliver && <NeedPerm perm="pos.delivery" action="issue delivery notes / gate passes" />}
      {canDeliver && (
      <Card title="Delivery note + gate pass (AC Warehouse Head)">
        <p className="mb-3 text-sm text-slate-600">Scan indoor + outdoor serials for every AC unit — no unit leaves the warehouse without serials and a gate pass. Delivery auto-registers warranty and creates the installation job for lines sold with installation. Partial delivery: set Deliver qty below the remaining qty.</p>
        <Field label="Invoice awaiting delivery">
          <SearchableSelect options={pending.map((s: any) => ({ value: s.id, label: `${s.saleNumber} — ${s.customerName} · ${money(s.totalAmount)} · ${s.deliveryStatus}` }))} value={saleId} onChange={pickSale} placeholder="Select invoice…" />
        </Field>
        <ListState state={listState} empty={!pending.length && !sale}>No invoices awaiting delivery in the latest 100 sales.</ListState>
        {sale && (
          <div className="mt-3">
            <Table head={["Item", "Sold", "Delivered", "Deliver now", "With installation", "Indoor / outdoor serial pairs (one row per unit)"]}>
              {sale.items.map((i: any) => {
                const remaining = Math.max(0, i.quantity - deliveredOf(i.id));
                const dq = qtyOf(i);
                if (!i.productId) return (
                  <tr key={i.id}><Td className="font-medium">{i.description}</Td><Td>{i.quantity}</Td><Td>—</Td><Td>—</Td><Td>{i.withInstallation ? "Yes" : "No"}</Td>
                    <Td><span className="text-slate-500">Service line — not delivered, shown for the gate-pass record</span></Td></tr>
                );
                return (
                <tr key={i.id}><Td className="font-medium">{i.description || i.product?.name}</Td><Td>{i.quantity}</Td><Td>{deliveredOf(i.id)}</Td>
                  <Td><input type="number" min="0" max={remaining} step={i.product?.isSerialized ? "1" : "any"} className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={deliverQty[i.id] === undefined ? remaining : deliverQty[i.id]} onChange={(e) => setDeliverQty({ ...deliverQty, [i.id]: e.target.value === "" ? "" : Number(e.target.value) })} />
                    {dq > remaining && <div className="text-xs font-semibold text-red-600">Above remaining {remaining}</div>}</Td>
                  <Td>{i.withInstallation ? "Yes" : "No"}</Td>
                  <Td>{i.product?.isSerialized ? Array.from({ length: Math.max(0, Math.floor(dq) || 0) }).map((_, k) => (
                    <div key={k} className="mb-1 flex gap-2">
                      <input placeholder="Indoor serial" className={inputCls} value={pairs[i.id]?.[k]?.indoorSerial || ""} onChange={(e) => { const arr = [...(pairs[i.id] || [])]; arr[k] = { ...(arr[k] || {}), indoorSerial: e.target.value }; setPairs({ ...pairs, [i.id]: arr }); }} />
                      <input placeholder="Outdoor serial" className={inputCls} value={pairs[i.id]?.[k]?.outdoorSerial || ""} onChange={(e) => { const arr = [...(pairs[i.id] || [])]; arr[k] = { ...(arr[k] || {}), outdoorSerial: e.target.value }; setPairs({ ...pairs, [i.id]: arr }); }} />
                    </div>
                  )) : <span className="text-slate-500">Counter item — no serials</span>}</Td></tr>
                );
              })}
            </Table>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              <Field label="Driver name *"><input className={inputCls} value={driverName} onChange={(e) => setDriverName(e.target.value)} /></Field>
              <Field label="Vehicle number *"><input className={inputCls} value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value)} /></Field>
              <Field label="Received / signed by (customer or driver) *"><input className={inputCls} value={signatureName} onChange={(e) => setSignatureName(e.target.value)} /></Field>
            </div>
            <button className={`${btnCls} mt-4`} disabled={busy} onClick={async () => {
              if (busy) return;
              if (!driverName.trim() || !vehicleNumber.trim() || !signatureName.trim()) return fail(new Error("Driver name, vehicle number and received/signed-by are required for a gate pass"));
              const items: any[] = [];
              for (const i of sale.items.filter((x: any) => x.productId)) {
                const remaining = Math.max(0, i.quantity - deliveredOf(i.id));
                const dq = qtyOf(i);
                if (!Number.isFinite(dq) || dq < 0) return fail(new Error(`"${i.description || i.product?.name}": deliver qty cannot be negative`));
                if (dq > remaining + 1e-9) return fail(new Error(`"${i.description || i.product?.name}": deliver qty ${dq} exceeds remaining ${remaining}`));
                if (dq === 0) continue;
                if (i.product?.isSerialized) {
                  if (!Number.isInteger(dq)) return fail(new Error(`"${i.description || i.product?.name}" is serialized — delivery quantity must be a whole number`));
                  const rows = (pairs[i.id] || []).slice(0, dq);
                  const seen = new Set<string>();
                  for (let k = 0; k < dq; k++) {
                    const indoor = String(rows[k]?.indoorSerial || "").trim();
                    const outdoor = String(rows[k]?.outdoorSerial || "").trim();
                    if (!indoor || !outdoor) return fail(new Error(`Unit ${k + 1} of "${i.description || i.product?.name}" needs BOTH indoor and outdoor serials scanned`));
                    const key = `${indoor.toLowerCase()}|${outdoor.toLowerCase()}`;
                    if (seen.has(key)) return fail(new Error(`Unit ${indoor} is scanned twice on this delivery`));
                    seen.add(key);
                  }
                  items.push({ saleItemId: i.id, quantity: dq, serialPairs: rows.map((p: any) => ({ indoorSerial: String(p.indoorSerial).trim(), outdoorSerial: String(p.outdoorSerial).trim() })) });
                } else {
                  items.push({ saleItemId: i.id, quantity: dq, serialPairs: [] });
                }
              }
              if (!items.length) return fail(new Error("Set a deliver qty above zero on at least one line"));
              setBusy(true);
              try {
                const d = await api("create_delivery", { saleId, items, driverName: driverName.trim(), vehicleNumber: vehicleNumber.trim(), signatureName: signatureName.trim() }, tx.key());
                setLastDelivery({ ...d.delivery, sale });
                flash(`Delivery ${d.delivery.deliveryNumber} · Gate pass ${d.delivery.gatePassNumber}${d.job ? ` · Installation job ${d.job.jobNumber} created for Dispatcher` : ""} · Warranty registered`);
                // Reset so the same invoice cannot be re-issued by a stray click (M20).
                setSaleId(""); setPairs({}); setDeliverQty({}); setDriverName(""); setVehicleNumber(""); setSignatureName(""); tx.rotate();
                reload();
              } catch (e) { fail(e); } finally { setBusy(false); }
            }}>{busy ? "Issuing…" : "Issue delivery note + gate pass"}</button>
            {lastDelivery && <button className={`${btn2Cls} ml-2`} onClick={() => printDoc("Delivery Note / Gate Pass", `<h1>${companyName()} — Delivery Note & Gate Pass</h1><h2>${esc(lastDelivery.deliveryNumber)} · Gate Pass ${esc(lastDelivery.gatePassNumber)} · Invoice ${esc(lastDelivery.sale.saleNumber)}</h2><p>Customer: ${esc(lastDelivery.customerName)}<br/>Driver: ${esc(lastDelivery.driverName || "")} · Vehicle: ${esc(lastDelivery.vehicleNumber || "")}</p><table><tr><th>Item</th><th>Qty</th><th>Indoor serial</th><th>Outdoor serial</th></tr>${lastDelivery.items.map((i: any) => `<tr><td>${esc(i.description)}</td><td>${i.quantity}</td><td>${esc(i.indoorSerial || "—")}</td><td>${esc(i.outdoorSerial || "—")}</td></tr>`).join("")}${(lastDelivery.sale.items || []).filter((i: any) => !i.productId).map((i: any) => `<tr><td>${esc(i.description)} (service line)</td><td>${i.quantity}</td><td>—</td><td>—</td></tr>`).join("")}</table><div class="sig"><div>Warehouse Incharge</div><div>Received by: ${esc(lastDelivery.signatureName || "")} (signature)</div></div>`, lastDelivery.id, lastDelivery.deliveryNumber)}>Print delivery + gate pass</button>}
          </div>
        )}
      </Card>
      )}
      <Card title="Invoices">
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search invoice / customer / FBR no.…" value={invQ} onChange={(e) => setInvQ(e.target.value)} />
        <ListState state={listState} empty={!shownSales.length}>No invoices match.</ListState>
        {!!shownSales.length && <>
        <Table head={["Invoice", "FBR no.", "Customer", "Salesman", "Total", "Balance", "Delivery", ""]}>
          {shownSales.map((s: any) => (
            <tr key={s.id}><Td className="font-semibold">{s.saleNumber}</Td><Td>{s.fbrInvoiceNumber || "—"}</Td><Td>{s.customerName}</Td><Td>{s.salesmanName}</Td><Td>{money(s.totalAmount)}</Td><Td>{money(s.balanceDue)}</Td><Td><Badge v={s.deliveryStatus} /></Td>
              <Td><button className={btn2Cls} onClick={() => printDoc("FBR Invoice", invoiceHtml(s, customers.find((c: any) => c.id === s.customerId) || null), s.id, s.saleNumber)}>Print invoice</button></Td></tr>
          ))}
        </Table>
        <WindowNote count={sales.length} cap={100} what="invoices" />
        </>}
      </Card>
    </div>
  );
}

function SerialsTab({ serials, products = [], locations, flash, fail, reload, listState }: any) {
  const can = useCan();
  const canRegister = can("pos.delivery");
  const [productId, setProductId] = useState("");
  const [location, setLocation] = useState(locations[0] || "");
  const [grnId, setGrnId] = useState("");
  const [addToStock, setAddToStock] = useState(false);
  const [pairsText, setPairsText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [transferBusy, setTransferBusy] = useState("");
  const tx = useTxKey();
  useEffect(() => { if (locations.length && !locations.includes(location)) setLocation(locations[0]); }, [locations]); // eslint-disable-line
  // Only serialized models can hold serial pairs (M21).
  const serializedOptions = products.filter((p: any) => p.isSerialized).map((p: any) => ({ value: p.id, label: `${p.name} (${p.sku}) — ${money(p.unitPrice)} · avail ${p.availableQty} · serial` }));
  const filtered = serials.filter((s: any) => !q || `${s.indoorSerial} ${s.outdoorSerial} ${s.customerName || ""} ${s.product?.name} ${s.status} ${s.location}`.toLowerCase().includes(q.toLowerCase()));
  const safePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / 50) - 1));
  const pageRows = filtered.slice(safePage * 50, safePage * 50 + 50);
  const byLocation: Record<string, number> = {};
  for (const s of serials) byLocation[`${s.location} · ${s.status}`] = (byLocation[`${s.location} · ${s.status}`] || 0) + 1;
  return (
    <div className="space-y-4">
      {!canRegister && <NeedPerm perm="pos.delivery" action="register or transfer serial units" />}
      {canRegister && (
      <Card title="Register serials at GRN (indoor + outdoor pair = one unit)">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="AC model / product (serialized only)"><SearchableSelect options={serializedOptions} value={productId} onChange={setProductId} placeholder={serializedOptions.length ? "Select model…" : "No serialized models — mark one in Price List"} /></Field>
          <Field label="Stock location"><SearchableSelect options={locations} value={location} onChange={setLocation} /></Field>
          <Field label="GRN reference (optional)"><input className={inputCls} value={grnId} onChange={(e) => setGrnId(e.target.value)} placeholder="GRN id / number" /></Field>
        </div>
        <Field label="Serial pairs — one per line: indoor,outdoor">
          <textarea className={`${inputCls} mt-2 h-28 font-mono`} value={pairsText} onChange={(e) => setPairsText(e.target.value)} placeholder={"IND-1001,OUT-2001\nIND-1002,OUT-2002"} />
        </Field>
        <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={addToStock} onChange={(e) => setAddToStock(e.target.checked)} /> Also add to stock against the GRN above (only if procurement GRN did not already stock these units; GRN ID required)</label>
        <button className={`${btnCls} mt-3`} disabled={busy} onClick={async () => {
          if (busy) return;
          if (!productId) return fail(new Error("Select a serialized AC model first"));
          if (addToStock && !grnId.trim()) return fail(new Error("GRN ID is required when adding these units to stock"));
          // Strict pair parsing with per-line errors (M21): no silent
          // token dropping, no single-serial lines, no duplicates.
          const lines = pairsText.split("\n").map((l) => l.trim()).filter(Boolean);
          if (!lines.length) return fail(new Error("Paste at least one indoor,outdoor pair"));
          const pairs: any[] = [];
          const seen = new Set<string>();
          for (let n = 0; n < lines.length; n++) {
            const parts = lines[n].split(/[,\t]+/).map((x) => x.trim()).filter(Boolean);
            if (parts.length !== 2) return fail(new Error(`Line ${n + 1} ("${lines[n]}") must be exactly indoor,outdoor`));
            const [indoorSerial, outdoorSerial] = parts;
            const key = `${indoorSerial.toLowerCase()}|${outdoorSerial.toLowerCase()}`;
            if (seen.has(key) || seen.has(indoorSerial.toLowerCase()) || seen.has(outdoorSerial.toLowerCase()))
              return fail(new Error(`Line ${n + 1}: serial ${indoorSerial} / ${outdoorSerial} is duplicated in this paste`));
            seen.add(key); seen.add(indoorSerial.toLowerCase()); seen.add(outdoorSerial.toLowerCase());
            pairs.push({ indoorSerial, outdoorSerial });
          }
          setBusy(true);
          try {
            const d = await api("register_serials", { productId, location, grnId: grnId.trim() || null, addToStock, pairs }, tx.key());
            tx.rotate();
            flash(`${d.serials.length} unit(s) registered as available at ${location}`); setPairsText(""); setGrnId(""); setAddToStock(false); reload();
          } catch (e) { fail(e); } finally { setBusy(false); }
        }}>{busy ? "Registering…" : "Register units"}</button>
      </Card>
      )}
      <Card title="Serial register & stock by location">
        <div className="mb-3 flex flex-wrap gap-2 text-sm">{Object.entries(byLocation).map(([k, v]) => <span key={k} className="rounded-full bg-slate-100 px-3 py-1 font-medium">{k}: {v}</span>)}</div>
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search serial / customer / model / status / location…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        <ListState state={listState} empty={!filtered.length}>No serial units match{canRegister ? " — register GRN pairs above" : ""}. Opening stock/serials are client data, not invented.</ListState>
        {!!filtered.length && <>
        <Table head={["Model", "Indoor", "Outdoor", "Status", "Location", "Customer", "Delivered", "Installed", "Transfer to"]}>
          {pageRows.map((s: any) => (
            <tr key={s.id}><Td className="max-w-[200px] truncate font-medium" title={s.product?.name}>{s.product?.name}</Td><Td className="whitespace-nowrap font-mono text-xs">{s.indoorSerial}</Td><Td className="whitespace-nowrap font-mono text-xs">{s.outdoorSerial}</Td><Td><Badge v={s.status} /></Td><Td>{s.location}</Td><Td>{s.customerName || "—"}</Td><Td>{dmy(s.deliveredAt)}</Td><Td>{dmy(s.installedAt)}</Td>
              <Td className="min-w-[150px]">{canRegister && ["available", "reserved"].includes(s.status) && (transferBusy === s.id
                ? <span className="text-sm text-slate-500">Transferring…</span>
                : <SearchableSelect options={locations.filter((l: string) => l !== s.location)} value="" placeholder="Transfer…" onChange={async (v: string) => { setTransferBusy(s.id); try { await api("transfer_serial", { serialId: s.id, toLocation: v }); flash(`Unit transferred to ${v} (transfer, not sale)`); reload(); } catch (e) { fail(e); } finally { setTransferBusy(""); } }} />)}</Td></tr>
          ))}
        </Table>
        <Pager page={safePage} setPage={setPage} total={filtered.length} pageSize={50} />
        <WindowNote count={serials.length} cap={200} what="serial units" />
        </>}
      </Card>
    </div>
  );
}

function WarrantyTab({ warranties, sales = [], flash, fail, reload, listState }: any) {
  const can = useCan();
  const canWarranty = can("pos.warranty");
  const canSync = can("pos.delivery|pos.reports");
  const canExtra = can("pos.sale|pos.delivery");
  const [q, setQ] = useState("");
  const [lookup, setLookup] = useState<any>(null);
  const [busy, setBusy] = useState("");
  const claimTx = useTxKey();
  const extraTx = useTxKey();
  const emptyClaim = { warrantyId: "", partDescription: "", quantity: 1, claimedAmount: 0 };
  const emptyExtra = { jobId: "", saleId: "", description: "Extra copper pipe (per foot)", quantity: 1, unitRate: 0 };
  const [claim, setClaim] = useState<any>(emptyClaim);
  const [extra, setExtra] = useState<any>(emptyExtra);
  // The serial actions bind to the LOOKED-UP unit, never the edited search
  // box (M22). Editing q clears the stale lookup.
  const lookedUpSerial = lookup?.found ? (lookup.serial.indoorSerial || lookup.serial.outdoorSerial) : "";
  return (
    <div className="space-y-4">
      <Card title="Warranty lookup by serial (complaint desk / Feedback)">
        <div className="flex gap-2">
          <input className={`${inputCls} max-w-md`} placeholder="Indoor or outdoor serial…" value={q} onChange={(e) => { setQ(e.target.value); setLookup(null); }} />
          <button className={btnCls} disabled={busy === "lookup"} onClick={async () => {
            if (!q.trim()) return fail(new Error("Enter an indoor or outdoor serial number"));
            setBusy("lookup");
            try { setLookup(await api(`warranty_lookup&q=${encodeURIComponent(q.trim())}`)); } catch (e) { fail(e); } finally { setBusy(""); }
          }}>{busy === "lookup" ? "Looking up…" : "Look up"}</button>
          {canSync && <button className={btn2Cls} disabled={busy === "sync"} onClick={async () => { setBusy("sync"); try { const d = await api("sync_installation", {}); flash(`Installation sync: ${d.updated} unit(s) marked Installed`); reload(); } catch (e) { fail(e); } finally { setBusy(""); } }}>Sync installed units</button>}
        </div>
        {lookup && (lookup.found ? (
          <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
            <b>{lookup.serial.product?.name}</b> · {lookup.serial.indoorSerial} / {lookup.serial.outdoorSerial} · <Badge v={lookup.serial.status} /> · Customer {lookup.serial.customerName || "—"}
            <div className={`mt-1 font-bold ${lookup.inWarranty ? "text-emerald-700" : "text-red-700"}`}>{lookup.inWarranty ? `IN WARRANTY until ${dmy(lookup.serial.warranty?.endDate)}` : "OUT OF WARRANTY"}</div>
            {lookup.serial.warranty && <div>Invoice {lookup.serial.warranty.invoiceNumber} · Installation job {lookup.serial.warranty.installationJobId || "—"}</div>}
            {canWarranty ? (
            <div className="mt-2 flex gap-2">
              <button className={btnCls} disabled={busy === "complaint"} onClick={async () => { setBusy("complaint"); try { const d = await api("create_complaint_job", { serial: lookedUpSerial }); flash(`Complaint job ${d.job.jobNumber} created for ${lookedUpSerial} (${d.inWarranty ? "in" : "out of"} warranty) — Dispatcher assigns`); } catch (e) { fail(e); } finally { setBusy(""); } }}>{busy === "complaint" ? "Creating…" : "Create complaint job"}</button>
              {lookup.serial.warranty?.installationJobId && <button className={btn2Cls} disabled={busy === "feedback"} onClick={async () => { setBusy("feedback"); try { await api("log_feedback", { jobId: lookup.serial.warranty.installationJobId, outcome: "approved", remarks: "Feedback call after delivery/installation" }); flash("Feedback call logged"); } catch (e) { fail(e); } finally { setBusy(""); } }}>Log feedback call</button>}
            </div>
            ) : <p className="mt-2 text-sm text-slate-600">Creating a complaint job or logging feedback needs the <b>pos.warranty</b> permission.</p>}
          </div>
        ) : <div className="mt-3 text-sm text-red-700">Serial not found in register.</div>)}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {!canWarranty ? (
          <Card title="Parts claim log (Midea brand claim)"><NeedPerm perm="pos.warranty" action="log warranty part claims" /></Card>
        ) : (
        <Card title="Parts claim log (Midea brand claim)">
          <div className="grid gap-3">
            <Field label="Warranty"><SearchableSelect options={warranties.map((w: any) => ({ value: w.id, label: `${w.serial?.product?.name} ${w.serial?.indoorSerial} — ${w.customerName || ""}` }))} value={claim.warrantyId} onChange={(v: string) => setClaim({ ...claim, warrantyId: v })} placeholder="Select warranty…" /></Field>
            <Field label="Part replaced under warranty *"><input className={inputCls} value={claim.partDescription} onChange={(e) => setClaim({ ...claim, partDescription: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Qty"><input type="number" min="1" step="1" className={inputCls} value={claim.quantity} onChange={(e) => setClaim({ ...claim, quantity: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
              <Field label="Claim amount"><input type="number" min="0" step="any" className={inputCls} value={claim.claimedAmount} onChange={(e) => setClaim({ ...claim, claimedAmount: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
            </div>
            <button className={btnCls} disabled={busy === "claim"} onClick={async () => {
              if (!claim.warrantyId) return fail(new Error("Select the warranty this part claim belongs to"));
              if (!String(claim.partDescription || "").trim()) return fail(new Error("Enter the part replaced under warranty"));
              if (!(Number(claim.quantity) > 0) || !Number.isInteger(Number(claim.quantity))) return fail(new Error("Claim qty must be a whole number above zero"));
              if (!(Number(claim.claimedAmount) >= 0)) return fail(new Error("Claim amount cannot be negative"));
              setBusy("claim");
              try { await api("warranty_claim", { ...claim, quantity: Number(claim.quantity), claimedAmount: Number(claim.claimedAmount) || 0 }, claimTx.key()); claimTx.rotate(); flash("Warranty part claim logged for brand claim"); setClaim(emptyClaim); reload(); }
              catch (e) { fail(e); } finally { setBusy(""); }
            }}>{busy === "claim" ? "Logging…" : "Log claim"}</button>
          </div>
        </Card>
        )}
        {!canExtra ? (
          <Card title="Installation extras (bill to customer)"><NeedPerm perm="pos.sale|pos.delivery" action="bill installation extras" /></Card>
        ) : (
        <Card title="Installation extras (bill to customer)">
          <div className="grid gap-3">
            <Field label="Original invoice (extra bills as a supplementary invoice)"><SearchableSelect options={sales.map((x: any) => ({ value: x.id, label: `${x.saleNumber} — ${x.customerName} · ${money(x.totalAmount)}` }))} value={extra.saleId} onChange={(v: string) => {
              const sale = sales.find((x: any) => x.id === v);
              setExtra({ ...extra, saleId: v, jobId: sale?.installationJobId || extra.jobId });
            }} placeholder="Select invoice…" /></Field>
            <Field label="Installation job ID (auto-filled from the invoice when known)"><input className={inputCls} value={extra.jobId} onChange={(e) => setExtra({ ...extra, jobId: e.target.value })} placeholder="Job ID from Jobs / warranty register" /></Field>
            <Field label="Extra (pipe / holes / brazing) *"><input className={inputCls} value={extra.description} onChange={(e) => setExtra({ ...extra, description: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Qty / feet"><input type="number" min="0" step="any" className={inputCls} value={extra.quantity} onChange={(e) => setExtra({ ...extra, quantity: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
              <Field label="Rate"><input type="number" min="0" step="any" className={inputCls} value={extra.unitRate} onChange={(e) => setExtra({ ...extra, unitRate: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
            </div>
            <p className="text-sm text-slate-700">Extra total before PRA tax: <b>{money2((Number(extra.quantity) || 0) * (Number(extra.unitRate) || 0))}</b> (PRA services tax added on the supplementary invoice)</p>
            <button className={btnCls} disabled={busy === "extra"} onClick={async () => {
              if (!extra.saleId) return fail(new Error("Select the original invoice for this extra"));
              if (!String(extra.description || "").trim()) return fail(new Error("Describe the extra (pipe / holes / brazing)"));
              if (!(Number(extra.quantity) > 0)) return fail(new Error("Extra qty / feet must be above zero"));
              if (!(Number(extra.unitRate) > 0)) return fail(new Error("Extra rate must be above zero"));
              setBusy("extra");
              try { const d = await api("installation_extra", { ...extra, quantity: Number(extra.quantity), unitRate: Number(extra.unitRate) }, extraTx.key()); extraTx.rotate(); flash(`Extra billed ${money(d.billed)} incl. PRA tax as supplementary invoice ${d.supplementarySaleNumber}`); setExtra(emptyExtra); reload(); }
              catch (e) { fail(e); } finally { setBusy(""); }
            }}>{busy === "extra" ? "Billing…" : "Add extra & bill"}</button>
          </div>
        </Card>
        )}
      </div>
      <Card title="Warranty register">
        <ListState state={listState} empty={!warranties.length}>No warranties yet — they register automatically on delivery.</ListState>
        {!!warranties.length && <>
        <Table head={["Model", "Indoor / Outdoor", "Customer", "Invoice", "Start", "Warranty end", "Status", "Claims"]}>
          {warranties.map((w: any) => (
            <tr key={w.id}><Td className="max-w-[200px] truncate font-medium" title={w.serial?.product?.name}>{w.serial?.product?.name}</Td><Td className="font-mono text-xs">{w.serial?.indoorSerial} / {w.serial?.outdoorSerial}</Td><Td>{w.customerName}</Td><Td>{w.invoiceNumber}</Td><Td>{dmy(w.startDate)}</Td><Td>{dmy(w.endDate)}</Td><Td><Badge v={new Date(w.endDate) < new Date() && w.status === "active" ? "expired" : w.status} /></Td><Td>{w.claims?.map((c: any) => `${c.partDescription} x${c.quantity} (${c.claimStatus})`).join("; ") || "—"}</Td></tr>
          ))}
        </Table>
        <WindowNote count={warranties.length} cap={200} what="warranties" />
        </>}
      </Card>
    </div>
  );
}

function ReturnsTab({ returns, sales, flash, fail, reload, listState }: any) {
  const can = useCan();
  const canRaise = can("pos.returns");
  const canReceive = can("pos.delivery|pos.returns");
  const [saleId, setSaleId] = useState("");
  const [reason, setReason] = useState("");
  const [returnType, setReturnType] = useState("return");
  const [qty, setQty] = useState<Record<string, any>>({});
  const [condition, setCondition] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const tx = useTxKey();
  const sale = sales.find((s: any) => s.id === saleId);
  // Already-returned qty per sale line from returns already raised (M23).
  const returnedOf = (itemId: string) => returns.filter((r: any) => r.saleId === saleId && !["rejected", "cancelled"].includes(r.status))
    .reduce((sum: number, r: any) => sum + (r.items || []).filter((i: any) => i.saleItemId === itemId).reduce((a: number, i: any) => a + (Number(i.quantity) || 0), 0), 0);
  return (
    <div className="space-y-4">
      {!canRaise && <NeedPerm perm="pos.returns" action="raise returns / exchanges" />}
      {canRaise && (
      <Card title="Raise return / exchange against original invoice (Manager approves)">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="Original invoice *"><SearchableSelect options={sales.map((s: any) => ({ value: s.id, label: `${s.saleNumber} — ${s.customerName} · ${money(s.totalAmount)}` }))} value={saleId} onChange={(v: string) => { setSaleId(v); setQty({}); setCondition({}); tx.rotate(); }} placeholder="Select invoice…" /></Field>
          <Field label="Type"><SearchableSelect options={["return", "exchange"]} value={returnType} onChange={setReturnType} /></Field>
          <Field label="Reason *"><input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        </div>
        {sale && <Table head={["Item", "Sold qty", "Already returned", "Return qty", "Condition on receipt"]}>
          {sale.items.map((i: any) => {
            const maxQty = Math.max(0, i.quantity - returnedOf(i.id));
            return (
            <tr key={i.id}><Td>{i.description || i.product?.name}</Td><Td>{i.quantity}</Td><Td>{returnedOf(i.id)}</Td>
              <Td><input type="number" min="0" max={maxQty} step={i.product?.isSerialized ? "1" : "any"} className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={qty[i.id] ?? 0} onChange={(e) => setQty({ ...qty, [i.id]: e.target.value === "" ? "" : Number(e.target.value) })} />
                {(Number(qty[i.id]) || 0) > maxQty && <div className="text-xs font-semibold text-red-600">Above returnable {maxQty}</div>}</Td>
              <Td><SearchableSelect options={["available", "damaged", "brand_claim"]} value={condition[i.id] || "available"} onChange={(v: string) => setCondition({ ...condition, [i.id]: v })} /></Td></tr>
            );
          })}
        </Table>}
        <button className={`${btnCls} mt-3`} disabled={busy === "raise"} onClick={async () => {
          if (busy) return;
          if (!saleId || !sale) return fail(new Error("Select the original invoice first"));
          if (!reason.trim()) return fail(new Error("Return reason is required"));
          const items: any[] = [];
          for (const i of sale.items) {
            const q = Number(qty[i.id]) || 0;
            if (q < 0) return fail(new Error(`"${i.description || i.product?.name}": return qty cannot be negative`));
            if (q === 0) continue;
            const maxQty = Math.max(0, i.quantity - returnedOf(i.id));
            if (q > maxQty + 1e-9) return fail(new Error(`"${i.description || i.product?.name}": return qty ${q} exceeds returnable ${maxQty} (sold ${i.quantity}, already returned ${returnedOf(i.id)})`));
            if (i.product?.isSerialized && !Number.isInteger(q)) return fail(new Error(`"${i.description || i.product?.name}" is serialized — return quantity must be a whole number`));
            items.push({ saleItemId: i.id, quantity: q, condition: condition[i.id] || "available" });
          }
          if (!items.length) return fail(new Error("Set a return qty above zero on at least one line"));
          setBusy("raise");
          try {
            const d = await api("create_return", { saleId, reason: reason.trim(), returnType, items }, tx.key());
            tx.rotate();
            flash(`${returnType} ${d.return.returnNumber} raised ${money(d.return.totalRefund)} — Manager approval pending, refund by original method (${d.originalMethod})`);
            setSaleId(""); setQty({}); setCondition({}); setReason(""); setReturnType("return");
            reload();
          } catch (e) { fail(e); } finally { setBusy(""); }
        }}>{busy === "raise" ? "Raising…" : "Raise return for approval"}</button>
        <p className="mt-2 text-sm text-slate-600">Exchange: after the credit note, sell the replacement unit as a new invoice. Posted invoices are never edited. Invoice picker covers the latest 100 sales.</p>
      </Card>
      )}
      <Card title="Returns & credit notes">
        <ListState state={listState} empty={!returns.length}>No returns yet.</ListState>
        {!!returns.length && <>
        <Table head={["Return", "Invoice", "Customer", "Refund", "Status", "Credit note", "FBR credit note", ""]}>
          {returns.map((r: any) => (
            <tr key={r.id}><Td className="font-semibold">{r.returnNumber}</Td><Td>{sales.find((s: any) => s.id === r.saleId)?.saleNumber || r.saleId}</Td><Td>{r.customerName}</Td><Td>{money(r.totalRefund)}</Td><Td><Badge v={r.status} /></Td><Td>{r.creditNoteNumber || "—"}</Td><Td>{r.fbrCreditNoteNumber || "—"}</Td>
              <Td className="flex gap-2">
                {canReceive && r.status === "approved" && <button className={btnCls} disabled={busy === r.id} onClick={async () => { setBusy(r.id); try { const d = await api("receive_return", { returnId: r.id }); flash(`Received. Credit note ${d.return.creditNoteNumber}, refund ${money(d.payout)} by ${d.refundMethod}`); reload(); } catch (e) { fail(e); } finally { setBusy(""); } }}>{busy === r.id ? "Receiving…" : "Warehouse receive + credit note"}</button>}
                {r.creditNoteNumber && <button className={btn2Cls} onClick={() => printDoc("Credit Note", `<h1>${companyName()} — Sales Return / FBR Credit Note</h1><h2>${esc(r.creditNoteNumber)} · FBR ${esc(r.fbrCreditNoteNumber || "—")} · Return ${esc(r.returnNumber)}</h2><p>Customer: ${esc(r.customerName)}<br/>Reason: ${esc(r.reason)}</p><table><tr><th>Item</th><th>Qty</th><th>Serials</th></tr>${r.items.map((i: any) => `<tr><td>${esc(i.description)}</td><td>${i.quantity}</td><td>${esc(i.indoorSerial || "")} ${esc(i.outdoorSerial || "")}</td></tr>`).join("")}</table><p><b>Refund ${money(r.totalRefund)}</b> (tax ${money(r.taxAmount)}) by original payment method.</p>`, r.id, r.creditNoteNumber)}>Print</button>}
              </Td></tr>
          ))}
        </Table>
        <WindowNote count={returns.length} cap={100} what="returns" />
        </>}
      </Card>
    </div>
  );
}

function RecoveriesTab({ data, flash, fail, reload, listState }: any) {
  const can = useCan();
  const canRecover = can("pos.recoveries|pos.sale");
  const canSettle = can("pos.recoveries");
  const canCheque = can("pos.recoveries|pos.approve");
  const [pay, setPay] = useState<Record<string, any>>({});
  const [settlement, setSettlement] = useState<any>(null); // {gross, charges, reference}
  const [settlementBusy, setSettlementBusy] = useState(false);
  const [settlementError, setSettlementError] = useState("");
  const [busy, setBusy] = useState("");
  const [chequeTarget, setChequeTarget] = useState<any>(null); // {cheque, action}
  const settlementTx = useTxKey();
  const rows = data?.rows || [];
  // Per-invoice recovery key: stable across a retry of that row's submit,
  // rotated after success so the next recovery posts as new (H5).
  const rowKeys = useRef<Record<string, string>>({});
  const rowKey = (id: string) => (rowKeys.current[id] = rowKeys.current[id] || newTxKey());
  return (
    <div className="space-y-4">
      <Card title="Receivables ageing by salesman (Accountants)">
        <ListState state={listState} empty={!data?.bySalesman?.length}>No credit outstanding.</ListState>
        {!!data?.bySalesman?.length && <>
        <Table head={["Salesman", "Current", "1–30 days", "31–60 days", "Over 60", "Total"]}>
          {(data?.bySalesman || []).map((r: any) => (
            <tr key={r.salesman}><Td className="font-semibold">{r.salesman}</Td><Td>{money(r.current)}</Td><Td>{money(r["1-30"])}</Td><Td>{money(r["31-60"])}</Td><Td className="font-semibold text-red-700">{money(r.over60)}</Td><Td className="font-bold">{money(r.total)}</Td></tr>
          ))}
        </Table>
        {data?.truncated && <p className="mt-2 text-xs font-semibold text-amber-700">Ageing covers the first {rows.length} of {data.totalOpen} open credit invoices — older balances beyond this window are not shown.</p>}
        </>}
        {canSettle ? <button className={`${btn2Cls} mt-3`} onClick={() => { setSettlementError(""); settlementTx.rotate(); setSettlement({ gross: "", charges: "", reference: "" }); }}>Record card settlement</button> : <p className="mt-3 text-sm text-slate-600">Recording a card settlement needs the <b>pos.recoveries</b> permission.</p>}
        {settlement && (
          <MoneyModal
            title="Record card settlement"
            confirmLabel="Post settlement"
            busy={settlementBusy}
            error={settlementError}
            onCancel={() => setSettlement(null)}
            onConfirm={async () => {
              const gross = Number(settlement.gross);
              const charges = Number(settlement.charges || 0);
              if (!Number.isFinite(gross) || gross <= 0) return setSettlementError("Enter the gross card amount settled by the bank (above zero).");
              if (!Number.isFinite(charges) || charges < 0) return setSettlementError("Card charges cannot be negative.");
              if (charges > gross) return setSettlementError("Card charges cannot exceed the gross settled amount.");
              if (!String(settlement.reference || "").trim()) return setSettlementError("Enter the bank settlement reference.");
              setSettlementBusy(true);
              setSettlementError("");
              try {
                await api("card_settlement", { grossAmount: gross, charges, reference: String(settlement.reference).trim() }, settlementTx.key());
                settlementTx.rotate();
                flash(`Card settlement posted: Bank ${money(gross - charges)} + Card Charges ${money(charges)} / Card Clearing ${money(gross)}`);
                setSettlement(null);
                reload();
              } catch (e: any) { setSettlementError(e.message || String(e)); } finally { setSettlementBusy(false); }
            }}
          >
            <Field label="Gross card amount settled by bank (PKR) *"><input type="number" min="0" step="any" autoFocus className={inputCls} value={settlement.gross} onChange={(e) => setSettlement({ ...settlement, gross: e.target.value })} /></Field>
            <Field label="Card charges deducted (PKR)"><input type="number" min="0" step="any" className={inputCls} value={settlement.charges} onChange={(e) => setSettlement({ ...settlement, charges: e.target.value })} /></Field>
            <Field label="Settlement reference *"><input className={inputCls} value={settlement.reference} onChange={(e) => setSettlement({ ...settlement, reference: e.target.value })} placeholder="Bank settlement / batch reference" /></Field>
            {Number(settlement.gross) > 0 && <p className="text-xs text-slate-600">Net to bank: <b>{money(Math.max(0, Number(settlement.gross) - Number(settlement.charges || 0)))}</b></p>}
          </MoneyModal>
        )}
      </Card>
      <Card title="Cheques pending clearance">
        <ConfirmDialog
          open={!!chequeTarget}
          danger={chequeTarget?.action === "bounce_cheque"}
          busy={busy === "cheque"}
          title={chequeTarget ? (chequeTarget.action === "bounce_cheque" ? `Mark cheque ${chequeTarget.cheque.reference || ""} BOUNCED?` : `Mark cheque ${chequeTarget.cheque.reference || ""} cleared?`) : ""}
          message={chequeTarget?.action === "bounce_cheque"
            ? `This reverses ${money(chequeTarget.cheque.amount)} back onto the customer balance. Only confirm once the bank has returned the cheque unpaid.`
            : `This posts ${money(chequeTarget?.cheque.amount)} as cleared bank funds. Only confirm once the bank shows the cheque cleared.`}
          confirmLabel={chequeTarget?.action === "bounce_cheque" ? "Yes, bounced" : "Yes, cleared"}
          cancelLabel="Not yet"
          onCancel={() => setChequeTarget(null)}
          onConfirm={async () => {
            if (!chequeTarget || busy) return;
            setBusy("cheque");
            try {
              await api(chequeTarget.action, { paymentId: chequeTarget.cheque.id });
              flash(chequeTarget.action === "bounce_cheque" ? `Cheque ${chequeTarget.cheque.reference} bounced — amount put back on the customer balance` : `Cheque ${chequeTarget.cheque.reference} cleared`);
              setChequeTarget(null);
              reload();
            } catch (e) { fail(e); } finally { setBusy(""); }
          }}
        />
        <ListState state={listState} empty={!(data?.pendingCheques || []).length}>No cheques pending clearance.</ListState>
        {!!(data?.pendingCheques || []).length && <>
        <Table head={["Cheque", "Bank", "Date", "Customer", "Kind", "Amount", ""]}>
          {(data?.pendingCheques || []).map((c: any) => (
            <tr key={c.id}><Td className="font-semibold">{c.reference || "—"}</Td><Td>{c.bankName || "—"}</Td><Td>{dmy(c.chequeDate)}</Td><Td>{c.customerName || "—"}</Td><Td>{c.kind}</Td><Td>{money(c.amount)}</Td>
              <Td className="flex gap-2">
                {canCheque ? <>
                <button className={btnCls} disabled={busy === "cheque"} onClick={() => setChequeTarget({ cheque: c, action: "clear_cheque" })}>Cleared</button>
                <button className={btn2Cls} disabled={busy === "cheque"} onClick={() => setChequeTarget({ cheque: c, action: "bounce_cheque" })}>Bounced</button>
                </> : <span className="text-sm text-slate-500">Needs pos.recoveries / pos.approve</span>}
              </Td></tr>
          ))}
        </Table>
        <WindowNote count={(data?.pendingCheques || []).length} cap={200} what="pending cheques" />
        </>}
      </Card>
      <Card title="Credit invoices — apply recovery payment">
        <p className="mb-2 text-xs text-slate-500">Amount + WHT (tax the customer deducted) together settle the balance: e.g. balance 100,000 with 5,000 WHT = receive 95,000 and enter WHT 5,000.</p>
        <ListState state={listState} empty={!rows.length}>No credit balances.</ListState>
        {!!rows.length && <>
        <Table head={["Invoice", "Customer", "Salesman", "Due", "Age", "Bucket", "Balance", "Recovery"]}>
          {rows.map((s: any) => {
            // Default amount always tracks the CURRENT balance until the
            // operator edits this row; after a partial recovery + reload
            // the box can never hold the old full balance (M24).
            const edited = pay[s.id];
            const p = edited || { method: "cash", amount: s.balanceDue, reference: "", whtAmount: 0 };
            const settleTotal = r2((Number(p.amount) || 0) + (Number(p.whtAmount) || 0));
            const over = settleTotal > s.balanceDue + 0.01;
            return (
              <tr key={s.id}><Td className="font-semibold">{s.saleNumber}</Td><Td>{s.customerName}</Td><Td>{s.salesmanName}</Td><Td>{dmy(s.dueDate)}</Td><Td>{s.ageDays}d</Td><Td><Badge v={s.bucket} /></Td><Td className="font-bold">{money2(s.balanceDue)}</Td>
                <Td>{canRecover ? <div className="flex flex-wrap items-center gap-1">
                  <SearchableSelect options={["cash", "card", "bank", "cheque"]} value={p.method} onChange={(v: string) => setPay({ ...pay, [s.id]: { ...p, method: v } })} />
                  <input type="number" min="0" step="any" className="w-28 rounded-lg border border-slate-300 px-2 py-1" value={p.amount} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, amount: e.target.value === "" ? "" : Number(e.target.value) } })} />
                  <input placeholder={p.method === "cheque" ? "Cheque no. *" : p.method === "cash" ? "Ref" : "Ref *"} className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={p.reference} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, reference: e.target.value } })} />
                  {p.method === "cheque" && <><input placeholder="Bank *" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={p.bankName || ""} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, bankName: e.target.value } })} /><DateField value={p.chequeDate || ""} onChange={(e: any) => setPay({ ...pay, [s.id]: { ...p, chequeDate: e.target.value } })} className="w-32 rounded-lg border border-slate-300 px-2 py-1" /></>}
                  <input type="number" min="0" step="any" placeholder="WHT" title="Tax deducted by customer" className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={p.whtAmount} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, whtAmount: e.target.value === "" ? "" : Number(e.target.value) } })} />
                  <button className={btnCls} disabled={busy === s.id} onClick={async () => {
                    if (busy) return;
                    if (!(Number(p.amount) > 0)) return fail(new Error("Recovery amount must be above zero"));
                    if ((Number(p.whtAmount) || 0) < 0) return fail(new Error("WHT cannot be negative"));
                    if (over) return fail(new Error(`Amount + WHT (${money(settleTotal)}) exceeds the balance ${money(s.balanceDue)} on ${s.saleNumber}`));
                    const payErr = paymentsError([{ ...p, amount: Number(p.amount) }]);
                    if (payErr) return fail(new Error(payErr));
                    setBusy(s.id);
                    try {
                      await api("record_recovery", { saleId: s.id, ...p, amount: Number(p.amount), whtAmount: Number(p.whtAmount) || 0 }, rowKey(s.id));
                      delete rowKeys.current[s.id];
                      setPay((prev) => { const next = { ...prev }; delete next[s.id]; return next; });
                      flash(`Recovery applied to ${s.saleNumber}`); reload();
                    } catch (e) { fail(e); } finally { setBusy(""); }
                  }}>{busy === s.id ? "Receiving…" : "Receive"}</button>
                  <span className={`text-xs font-semibold ${over ? "text-red-700" : "text-slate-500"}`}>settles {money2(settleTotal)} of {money2(s.balanceDue)}{over ? " — over balance" : ""}</span>
                </div> : <span className="text-sm text-slate-500">Needs pos.recoveries / pos.sale</span>}</Td></tr>
            );
          })}
        </Table>
        {data?.truncated && <p className="mt-2 text-xs font-semibold text-amber-700">Showing {rows.length} of {data.totalOpen} open credit invoices.</p>}
        </>}
      </Card>
    </div>
  );
}

function RegisterTab({ session, locations, flash, fail, reload, overviewLoading }: any) {
  const can = useCan();
  const canRegister = can("accounts.cashier_register");
  const canDeposit = can("accounts.cashier_register|pos.recoveries");
  const [float, setFloat] = useState<any>(0);
  const [branch, setBranch] = useState(locations[1] || locations[0] || "Counter");
  const [denoms, setDenoms] = useState<Record<string, any>>({});
  const [varianceReason, setVarianceReason] = useState("");
  const [drop, setDrop] = useState<any>({ dropType: "cash_out", amount: 0, reason: "" });
  const [zReport, setZReport] = useState<any>(null);
  const [depositTarget, setDepositTarget] = useState<any>(null);
  const [depositRef, setDepositRef] = useState("");
  const [depositBusy, setDepositBusy] = useState(false);
  const [depositError, setDepositError] = useState("");
  const [past, setPast] = useState<any[]>([]);
  const [pastState, setPastState] = useState<any>({ loading: true, error: "" });
  const [busy, setBusy] = useState("");
  const openTx = useTxKey();
  const closeTx = useTxKey();
  const dropTx = useTxKey();
  const depositTx = useTxKey();
  useEffect(() => { if (locations.length && !locations.includes(branch)) setBranch(locations[1] || locations[0]); }, [locations]); // eslint-disable-line
  // Past sessions (H8): dedicated register_sessions read gated like the
  // register section (accounts.cashier_register) so a pure cashier can
  // deposit; falls back to reports for reports holders. Errors surface —
  // never a fake "No register sessions yet".
  const loadPast = useCallback(async () => {
    setPastState((st: any) => ({ loading: true, error: st.error }));
    try {
      const d = await api("register_sessions").catch(() => api("reports"));
      setPast(d.sessions || []);
      setPastState({ loading: false, error: "" });
    } catch (e: any) {
      setPastState({ loading: false, error: e.message || String(e) });
    }
  }, []);
  useEffect(() => { loadPast(); }, [session?.id, zReport, loadPast]);
  // X figures refresh while the tab sits open (M25): on focus + every 60s.
  useEffect(() => {
    const onFocus = () => { reload(); loadPast(); };
    window.addEventListener("focus", onFocus);
    const iv = setInterval(onFocus, 60000);
    return () => { window.removeEventListener("focus", onFocus); clearInterval(iv); };
  }, [reload, loadPast]);
  const counted = Object.entries(denoms).reduce((s, [d, c]) => s + Number(d) * Math.max(0, Number(c) || 0), 0);
  const expected = session ? r2(session.openingFloat + session.cashSalesAmount + session.cashInTotal - session.cashOutTotal - (session.refundsTotal || 0)) : 0;
  const variance = r2(counted - expected);
  return (
    <div className="space-y-4">
      {!canRegister && <NeedPerm perm="accounts.cashier_register" action="open, move drawer cash in, or Z-close a register shift" />}
      {overviewLoading ? (
        <Card title="Register shift"><p className="text-sm text-slate-500">Loading register session…</p></Card>
      ) : !canRegister ? null : !session ? (
        <Card title="Open shift (Cashier)">
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Cash float counted"><input type="number" min="0" step="any" className={inputCls} value={float} onChange={(e) => setFloat(e.target.value === "" ? "" : Number(e.target.value))} /></Field>
            <Field label="Register / branch"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          </div>
          <button className={`${btnCls} mt-3`} disabled={busy === "open"} onClick={async () => {
            if (!(Number(float) >= 0)) return fail(new Error("Opening float cannot be negative — count the drawer cash"));
            setBusy("open");
            try { const d = await api("open_register", { openingFloat: Number(float) || 0, branch }, openTx.key()); openTx.rotate(); flash(`Shift ${d.session.sessionNumber} open with float ${money(float)}`); reload(); loadPast(); }
            catch (e) { fail(e); } finally { setBusy(""); }
          }}>{busy === "open" ? "Opening…" : "Open shift"}</button>
        </Card>
      ) : (
        <Card title={`X report — ${session.sessionNumber} (${session.cashierName})`}>
          <div className="grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
            {[["Float", session.openingFloat], ["Cash sales", session.cashSalesAmount], ["Card", session.cardTotal], ["Bank", session.bankTotal], ["Cheque", session.chequeTotal], ["Credit", session.creditTotal], ["Cash in / recoveries", session.cashInTotal], ["Payouts", session.cashOutTotal], ["Refunds", session.refundsTotal], ["Expected cash in drawer", expected]].map(([k, v]: any) => (
              <div key={k} className="rounded-xl bg-slate-50 p-3"><div className="text-xs font-semibold uppercase text-slate-500">{k}</div><div className="text-lg font-bold">{money(v)}</div></div>
            ))}
          </div>
          <div className="mt-4 grid gap-3 md:grid-cols-4">
            <Field label="Cash in / payout"><SearchableSelect options={["cash_in", "cash_out"]} value={drop.dropType} onChange={(v: string) => setDrop({ ...drop, dropType: v })} /></Field>
            <Field label="Amount *"><input type="number" min="0" step="any" className={inputCls} value={drop.amount} onChange={(e) => setDrop({ ...drop, amount: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
            <Field label="Reason *"><input className={inputCls} value={drop.reason} onChange={(e) => setDrop({ ...drop, reason: e.target.value })} /></Field>
            <div className="flex items-end"><button className={btn2Cls} disabled={busy === "drop"} onClick={async () => {
              if (!(Number(drop.amount) > 0)) return fail(new Error("Drawer movement amount must be above zero"));
              if (!String(drop.reason || "").trim()) return fail(new Error("Drawer movement needs a reason"));
              setBusy("drop");
              try { await api("cash_drop", { ...drop, amount: Number(drop.amount), reason: String(drop.reason).trim() }, dropTx.key()); dropTx.rotate(); flash("Drawer movement recorded"); setDrop({ dropType: "cash_out", amount: 0, reason: "" }); reload(); }
              catch (e) { fail(e); } finally { setBusy(""); }
            }}>{busy === "drop" ? "Recording…" : "Record"}</button></div>
          </div>
          <h3 className="mt-5 font-bold">Z close — count cash by denomination</h3>
          <div className="mt-2 grid grid-cols-3 gap-2 md:grid-cols-6">
            {[5000, 1000, 500, 100, 50, 20, 10].map((d) => (
              <Field key={d} label={`Rs ${d} notes`}><input type="number" min="0" step="1" className={inputCls} value={denoms[String(d)] ?? 0} onChange={(e) => setDenoms({ ...denoms, [String(d)]: e.target.value === "" ? "" : Math.max(0, Math.floor(Number(e.target.value) || 0)) })} /></Field>
            ))}
          </div>
          <div className="mt-2 text-sm">Counted <b>{money2(counted)}</b> · Expected <b>{money2(expected)}</b> · Variance <b className={variance === 0 ? "text-emerald-700" : "text-red-700"}>{money2(variance)}</b></div>
          <Field label={variance !== 0 ? "Variance reason * (Manager approval if any difference)" : "Variance reason (Manager approval if any difference)"}><input className={inputCls} value={varianceReason} onChange={(e) => setVarianceReason(e.target.value)} /></Field>
          <button className={`${btnCls} mt-3`} disabled={busy === "close"} onClick={async () => {
            if (variance !== 0 && !varianceReason.trim()) return fail(new Error("Variance reason is required when counted cash differs from expected"));
            setBusy("close");
            try {
              const cleanDenoms = Object.fromEntries(Object.entries(denoms).map(([d, c]) => [d, Math.max(0, Math.floor(Number(c) || 0))]));
              const d = await api("close_register", { denominations: cleanDenoms, varianceReason: varianceReason.trim() }, closeTx.key());
              closeTx.rotate();
              setZReport(d.zReport); setDenoms({}); setVarianceReason("");
              flash(`Z close done. Variance ${money(d.zReport.discrepancy)} (${d.zReport.varianceStatus}). Deposit cash to bank next morning.`);
              reload(); loadPast();
            } catch (e) { fail(e); } finally { setBusy(""); }
          }}>{busy === "close" ? "Closing…" : "Run Z close"}</button>
          {zReport && <p className="mt-2 text-sm font-semibold text-emerald-800">Last Z: expected {money(zReport.expectedCash)} · counted {money(zReport.closingCash)} · variance {money(zReport.discrepancy)} ({zReport.varianceStatus}) — print it from Past Z reports below.</p>}
        </Card>
      )}
      <Card title="Past Z reports & bank deposit">
        <div className="mb-2 flex items-center gap-3">
          <button className={btn2Cls} onClick={() => { reload(); loadPast(); }}>↻ Refresh sessions</button>
          {pastState.loading && <span className="text-xs text-slate-500">Loading sessions…</span>}
        </div>
        <ListState state={pastState} empty={!past.length}>No register sessions yet.</ListState>
        {!!past.length && <>
        <Table head={["Session", "Cashier", "Opened", "Closed", "Expected", "Counted", "Variance", "Variance status", "Deposit", ""]}>
          {past.map((s: any) => (
            <tr key={s.id}><Td className="font-semibold">{s.sessionNumber}</Td><Td>{s.cashierName}</Td><Td>{dmy(s.openedAt)}</Td><Td>{dmy(s.closedAt)}</Td><Td>{money(s.expectedCash)}</Td><Td>{money(s.closingCash)}</Td><Td>{money(s.discrepancy)}</Td><Td><Badge v={s.varianceStatus} /></Td><Td><Badge v={s.depositStatus} /> {s.depositAmount ? money(s.depositAmount) : ""}</Td>
              <Td className="flex gap-2">
                <button className={btn2Cls} onClick={() => printDoc("Z Report", `<h1>Z Report ${esc(s.sessionNumber)}</h1><p>Cashier ${esc(s.cashierName)} · ${dmy(s.openedAt)} – ${dmy(s.closedAt)}</p><table><tr><td>Float</td><td class="r">${money(s.openingFloat)}</td></tr><tr><td>Cash sales</td><td class="r">${money(s.cashSalesAmount)}</td></tr><tr><td>Card / Bank / Cheque / Credit</td><td class="r">${money(s.cardTotal)} / ${money(s.bankTotal)} / ${money(s.chequeTotal)} / ${money(s.creditTotal)}</td></tr><tr><td>Expected cash</td><td class="r">${money(s.expectedCash)}</td></tr><tr><td>Counted</td><td class="r">${money(s.closingCash)}</td></tr><tr class="tot"><td>Variance (${esc(s.varianceStatus)})</td><td class="r">${money(s.discrepancy)}</td></tr></table>`, s.id, s.sessionNumber)}>Print Z</button>
                {canDeposit && s.status === "closed" && s.depositStatus !== "deposited" && <button className={btnCls} onClick={() => { setDepositError(""); setDepositRef(""); depositTx.rotate(); setDepositTarget(s); }}>Deposit to bank</button>}
              </Td></tr>
          ))}
        </Table>
        <WindowNote count={past.length} cap={30} what="register sessions" />
        </>}
      </Card>
      {depositTarget && (
        <MoneyModal
          title={`Deposit cash to bank — ${depositTarget.sessionNumber}`}
          confirmLabel={`Deposit ${money(depositTarget.closingCash)}`}
          busy={depositBusy}
          error={depositError}
          onCancel={() => setDepositTarget(null)}
          onConfirm={async () => {
            if (!depositRef.trim()) return setDepositError("Enter the bank deposit slip / reference number.");
            setDepositBusy(true);
            setDepositError("");
            try {
              await api("deposit_cash", { sessionId: depositTarget.id, amount: depositTarget.closingCash, reference: depositRef.trim() }, depositTx.key());
              depositTx.rotate();
              flash(`Deposited ${money(depositTarget.closingCash)} against ${depositTarget.sessionNumber}`);
              setDepositTarget(null);
              reload(); loadPast(); // row must flip to deposited (H8)
            } catch (e: any) { setDepositError(e.message || String(e)); } finally { setDepositBusy(false); }
          }}
        >
          <p className="text-sm text-slate-700">Counted cash for this closed shift: <b>{money(depositTarget.closingCash)}</b></p>
          <Field label="Bank deposit reference *"><input autoFocus className={inputCls} value={depositRef} onChange={(e) => setDepositRef(e.target.value)} placeholder="Deposit slip / transaction reference" /></Field>
        </MoneyModal>
      )}
    </div>
  );
}

function ApprovalsTab({ approvals, flash, fail, reload, listState }: any) {
  const can = useCan();
  const canApprove = can("pos.approve");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [filter, setFilter] = useState("pending");
  const [q, setQ] = useState("");
  const shown = approvals
    .filter((a: any) => filter === "all" || a.status === filter)
    .filter((a: any) => !q || `${a.type} ${a.refNumber || ""} ${a.requestedBy} ${a.reason || ""}`.toLowerCase().includes(q.toLowerCase()))
    .slice()
    .sort((a: any, b: any) => (a.status === "pending" ? 0 : 1) - (b.status === "pending" ? 0 : 1) || new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
  const decide = async (a: any, approve: boolean) => {
    if (busy) return;
    setBusy(a.id);
    try {
      await api("decide_approval", { approvalId: a.id, approve, note: (notes[a.id] || "").trim() });
      flash(approve ? "Approved" : "Rejected");
      setNotes((prev) => { const next = { ...prev }; delete next[a.id]; return next; });
      reload();
    } catch (e) { fail(e); } finally { setBusy(""); }
  };
  return (
    <Card title="Manager approvals — discounts, below-minimum, credit, returns, cash variance">
      {!canApprove && <p className="mb-3 text-sm text-slate-600">You can see your own approval requests here. Approving or rejecting needs the <b>pos.approve</b> permission (Manager).</p>}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {[["pending", "Pending"], ["approved", "Approved"], ["rejected", "Rejected"], ["all", "All"]].map(([v, label]) => (
          <button key={v} className={filter === v ? btnCls : btn2Cls} onClick={() => setFilter(v)}>{label}{v === "pending" ? ` (${approvals.filter((a: any) => a.status === "pending").length})` : ""}</button>
        ))}
        <input className={`${inputCls} max-w-xs`} placeholder="Search type / reference / requester…" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ListState state={listState} empty={!shown.length}>No {filter === "all" ? "" : filter} approval requests.</ListState>
      {!!shown.length && <>
      <Table head={["Type", "Reference", "Requested by", "Amount / %", "Reason", "Status", "Expires", "Decided by", ""]}>
        {shown.map((a: any) => {
          const expired = a.status === "pending" && a.expiresAt && new Date(a.expiresAt) < new Date();
          return (
          <tr key={a.id}><Td><Badge v={a.type} /></Td><Td className="font-mono text-xs">{a.refNumber || a.refId}<div className="text-slate-400">{a.id}</div></Td><Td>{a.requestedBy}</Td><Td>{money(a.amount)}{a.percent ? ` · ${a.percent}%` : ""}</Td><Td>{a.reason}</Td><Td><Badge v={expired ? "expired" : a.status} /></Td><Td className={expired ? "font-semibold text-red-700" : ""}>{a.expiresAt ? dmy(a.expiresAt) : "—"}</Td><Td>{a.decidedBy || "—"}</Td>
            <Td>{canApprove && a.status === "pending" && !expired && <div className="flex flex-wrap items-center gap-2">
              <input className="w-44 rounded-lg border border-slate-300 px-2 py-1" placeholder="Decision note" value={notes[a.id] || ""} onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })} />
              <button className={btnCls} disabled={busy === a.id} onClick={() => decide(a, true)}>{busy === a.id ? "Deciding…" : "Approve"}</button>
              <button className={btn2Cls} disabled={busy === a.id} onClick={() => decide(a, false)}>Reject</button>
            </div>}</Td></tr>
          );
        })}
      </Table>
      <WindowNote count={approvals.length} cap={100} what="approval requests" />
      </>}
    </Card>
  );
}

function PriceTab({ products, customers, flash, fail, reload, catalogReady }: any) {
  const can = useCan();
  const canEdit = can("pos.price_list");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [creditQ, setCreditQ] = useState("");
  const [creditPage, setCreditPage] = useState(0);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [credit, setCredit] = useState<Record<string, any>>({});
  const [busy, setBusy] = useState("");
  const filtered = products.filter((p: any) => !q || `${p.name} ${p.sku} ${p.category || ""}`.toLowerCase().includes(q.toLowerCase()));
  const creditFiltered = (customers || []).filter((c: any) => !creditQ || `${c.name} ${c.phone}`.toLowerCase().includes(creditQ.toLowerCase()));
  const zeroPriced = products.filter((p: any) => !(p.unitPrice > 0)).length;
  const safePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / 25) - 1));
  const safeCreditPage = Math.min(creditPage, Math.max(0, Math.ceil(creditFiltered.length / 25) - 1));
  const clearEdit = (id: string) => setEdits((prev) => { const next = { ...prev }; delete next[id]; return next; });
  const clearCredit = (id: string) => setCredit((prev) => { const next = { ...prev }; delete next[id]; return next; });
  return (
    <div className="space-y-4">
      {!canEdit && <NeedPerm perm="pos.price_list" action="edit prices or customer credit limits" />}
      <Card title="Price list — sale / minimum / cost (Head of Accounts)">
        <p className="mb-2 text-sm text-slate-600">{catalogReady ? `${zeroPriced} item(s) at PKR 0 are unsellable until priced here.` : "Loading catalog…"} Below minimum price needs Manager approval. Price list and opening stock are client data — not invented.</p>
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search item / SKU / category…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        {!catalogReady ? <p className="py-3 text-sm text-slate-500">Loading price list…</p> : !filtered.length ? <p className="py-3 text-sm text-slate-500">No items match.</p> : <>
        <Table head={["Item", "Category", "Stock avail", "Sale price", "Minimum", "Cost", "Serial unit?", "Warranty months", ""]}>
          {filtered.slice(safePage * 25, safePage * 25 + 25).map((p: any) => {
            const e = edits[p.id] || {};
            const val = (k: string) => (e[k] !== undefined ? e[k] : p[k]);
            const dirty = Object.keys(e).length > 0;
            return (
              <tr key={p.id}><Td className="min-w-[220px]"><div className="font-medium">{p.name}</div><div className="text-xs text-slate-500">{p.sku} · {p.unit}</div></Td>
                <Td className="min-w-[11rem]"><input disabled={!canEdit} className="w-44 shrink-0 rounded-lg border border-slate-300 px-2 py-1" value={val("category") || ""} placeholder="Category" title={val("category") || "Category, e.g. HVAC Units"} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, category: ev.target.value } })} /></Td>
                <Td>{p.availableQty} <span className="text-xs text-slate-500">(stock {p.stockQuantity}, reserved {p.reservedQty})</span></Td>
                {["unitPrice", "minPrice", "costPrice"].map((k) => (
                  <Td key={k}><input disabled={!canEdit} type="number" min="0" step="any" className={`w-32 rounded-lg border px-2 py-1 ${k === "unitPrice" && !(val(k) > 0) ? "border-red-400 bg-red-50" : "border-slate-300"}`} value={val(k) ?? ""} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, [k]: ev.target.value === "" ? "" : Number(ev.target.value) } })} /></Td>
                ))}
                <Td><input disabled={!canEdit} type="checkbox" checked={!!val("isSerialized")} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, isSerialized: ev.target.checked } })} /></Td>
                <Td><input disabled={!canEdit} type="number" min="0" step="1" className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={val("warrantyMonths") ?? ""} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, warrantyMonths: ev.target.value === "" ? "" : Number(ev.target.value) } })} /></Td>
                <Td>{canEdit && <button className={btn2Cls} disabled={busy === p.id || !dirty} onClick={async () => {
                  for (const k of ["unitPrice", "minPrice", "costPrice"]) {
                    if (e[k] !== undefined && !(Number(e[k]) >= 0)) return fail(new Error(`${p.name}: prices cannot be negative or blank`));
                  }
                  if (e.warrantyMonths !== undefined && !(Number(e.warrantyMonths) >= 0)) return fail(new Error(`${p.name}: warranty months cannot be negative`));
                  const sale = e.unitPrice !== undefined ? Number(e.unitPrice) : p.unitPrice;
                  const min = e.minPrice !== undefined ? Number(e.minPrice) : p.minPrice;
                  if (min > 0 && sale > 0 && min > sale) return fail(new Error(`${p.name}: minimum price ${money(min)} is above sale price ${money(sale)}`));
                  setBusy(p.id);
                  try { await api("update_price", { productId: p.id, ...e }); clearEdit(p.id); flash(`Price updated: ${p.name}`); reload(); }
                  catch (err) { fail(err); } finally { setBusy(""); }
                }}>{busy === p.id ? "Saving…" : "Save"}</button>}</Td></tr>
            );
          })}
        </Table>
        <Pager page={safePage} setPage={setPage} total={filtered.length} pageSize={25} />
        </>}
      </Card>
      <Card title="Customer credit limits (Head of Accounts)">
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search customer / phone…" value={creditQ} onChange={(e) => { setCreditQ(e.target.value); setCreditPage(0); }} />
        {!catalogReady ? <p className="py-3 text-sm text-slate-500">Loading customers…</p> : !creditFiltered.length ? <p className="py-3 text-sm text-slate-500">No customers match.</p> : <>
        <Table head={["Customer", "Phone", "Credit approved", "Credit limit", "Terms days", "Tax-inclusive", ""]}>
          {creditFiltered.slice(safeCreditPage * 25, safeCreditPage * 25 + 25).map((c: any) => {
            const e = credit[c.id] || {};
            const val = (k: string) => (e[k] !== undefined ? e[k] : c[k]);
            const dirty = Object.keys(e).length > 0;
            return (
              <tr key={c.id}><Td className="font-medium">{c.name}{c.taxExempt ? <span className="ml-1 text-xs font-semibold text-emerald-700">TAX EXEMPT</span> : null}</Td><Td>{c.phone}</Td>
                <Td><input disabled={!canEdit} type="checkbox" checked={!!val("creditApproved")} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditApproved: ev.target.checked } })} /></Td>
                <Td><input disabled={!canEdit} type="number" min="0" step="any" className="w-32 rounded-lg border border-slate-300 px-2 py-1" value={val("creditLimit") ?? ""} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditLimit: ev.target.value === "" ? "" : Number(ev.target.value) } })} /></Td>
                <Td><input disabled={!canEdit} type="number" min="0" step="1" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={val("creditTermsDays") ?? ""} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditTermsDays: ev.target.value === "" ? "" : Number(ev.target.value) } })} /></Td>
                <Td>{c.taxInclusive ? "Yes" : "No"}</Td>
                <Td>{canEdit && <button className={btn2Cls} disabled={busy === c.id || !dirty} onClick={async () => {
                  const creditLimit = Number(val("creditLimit"));
                  const creditTermsDays = Number(val("creditTermsDays"));
                  if (!(creditLimit >= 0)) return fail(new Error(`${c.name}: credit limit cannot be negative or blank`));
                  if (!(creditTermsDays >= 0)) return fail(new Error(`${c.name}: credit terms days cannot be negative or blank`));
                  if (val("creditApproved") && !(creditLimit > 0)) return fail(new Error(`${c.name}: approved credit needs a limit above zero`));
                  setBusy(c.id);
                  // Only the credit fields travel (M27) — never re-send the
                  // customer's name/phone/CNIC from a stale catalog snapshot.
                  // Dedicated action first (H9: a pure pos.price_list holder
                  // must be able to save credit); credit-only upsert as fallback.
                  const payload = { id: c.id, customerId: c.id, creditApproved: !!val("creditApproved"), creditLimit, creditTermsDays };
                  try {
                    await api("update_customer_credit", payload).catch(async (err: any) => {
                      if (/invalid action|unknown action/i.test(err.message || "")) return api("upsert_customer", payload);
                      throw err;
                    });
                    clearCredit(c.id);
                    flash(`Credit set for ${c.name}`); reload();
                  } catch (err) { fail(err); } finally { setBusy(""); }
                }}>{busy === c.id ? "Saving…" : "Save"}</button>}</Td></tr>
            );
          })}
        </Table>
        <Pager page={safeCreditPage} setPage={setCreditPage} total={creditFiltered.length} pageSize={25} />
        </>}
      </Card>
    </div>
  );
}

function ReportsTab({ data, fail, reload, listState }: any) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [local, setLocal] = useState<any>(null);
  const [rangeLabel, setRangeLabel] = useState("Last 30 days");
  const [busy, setBusy] = useState(false);
  const d = local || data;
  const section = (title: string, rows: any[], cols: Array<[string, (r: any) => any]>, totalOf?: (r: any) => number) => (
    <Card title={title}>
      {listState?.loading && !d ? <p className="py-3 text-sm text-slate-500">Loading report…</p>
        : listState?.error && !d ? <p className="py-3 text-sm font-semibold text-red-700">Could not load reports: {listState.error}</p>
        : <>
      <Table head={cols.map((c) => c[0])}>
        {(rows || []).slice(0, 60).map((r: any, i: number) => <tr key={i}>{cols.map(([h, f]) => <Td key={h}>{f(r)}</Td>)}</tr>)}
        {!(rows || []).length && <EmptyRow cols={cols.length}>No data in range.</EmptyRow>}
        {!!(rows || []).length && totalOf && <tr className="font-bold"><Td>Total ({(rows || []).length} rows)</Td>{cols.slice(1).map(([h], i) => <Td key={h}>{i === cols.length - 2 ? money((rows || []).reduce((sum: number, r: any) => sum + (Number(totalOf(r)) || 0), 0)) : ""}</Td>)}</tr>}
      </Table>
      {(rows || []).length > 60 && <p className="mt-2 text-xs font-semibold text-amber-700">Showing first 60 of {(rows || []).length} rows — narrow the date range for the rest. Total above covers all {(rows || []).length} rows.</p>}
      </>}
    </Card>
  );
  return (
    <div className="space-y-4">
      <Card title="POS reports">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="From (DD/MM/YYYY)"><DateField value={from} onChange={(e: any) => setFrom(e.target.value)} className={inputCls} /></Field>
          <Field label="To (DD/MM/YYYY)"><DateField value={to} onChange={(e: any) => setTo(e.target.value)} className={inputCls} /></Field>
          <button className={btnCls} disabled={busy} onClick={async () => {
            if (!from || !to) return fail(new Error("Pick both From and To dates, or use Last 30 days"));
            if (from > to) return fail(new Error("From date is after To date — swap them"));
            setBusy(true);
            try { setLocal(await api(`reports&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`)); setRangeLabel(`${dmy(from)} – ${dmy(to)}`); }
            catch (e) { fail(e); } finally { setBusy(false); }
          }}>{busy ? "Running…" : "Run report"}</button>
          <button className={btn2Cls} onClick={() => { setLocal(null); setFrom(""); setTo(""); setRangeLabel("Last 30 days"); reload(); }}>Last 30 days</button>
          <span className="text-sm font-semibold text-slate-600">Showing: {rangeLabel}{d?.truncated ? " · server window truncated — narrow the range" : ""}</span>
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {section("Daily sales by branch", d?.dailyByBranch, [["Day · Branch", (r) => r.name], ["Sales", (r) => money(r.total)]], (r) => r.total)}
        {section("Sales by salesman", d?.bySalesman, [["Salesman", (r) => r.name], ["Sales", (r) => money(r.total)]], (r) => r.total)}
        {section("Receipts by payment method", d?.byPaymentMethod, [["Method", (r) => r.name], ["Amount", (r) => money(r.total)]], (r) => r.total)}
        {section("Units sold by model", d?.unitsByModel, [["Model / item", (r) => r.name], ["Qty", (r) => r.total]], (r) => r.total)}
        {section("Discounts given", d?.discounts, [["Invoice", (r) => r.saleNumber], ["Customer", (r) => r.customer], ["Salesman", (r) => r.salesman], ["Discount", (r) => money(r.discount)]], (r) => r.discount)}
        {section("Cash variance (Z)", d?.variance, [["Session", (r) => r.session], ["Cashier", (r) => r.cashier], ["Expected", (r) => money(r.expected)], ["Counted", (r) => money(r.counted)], ["Variance", (r) => money(r.discrepancy)], ["Status", (r) => <Badge v={r.status} />]], (r) => r.discrepancy)}
        {section("Bookings & reserved stock", d?.bookings, [["Booking", (r) => r.bookingNumber], ["Customer", (r) => r.customerName], ["Advance", (r) => money(r.advancePaid)], ["Reserved items", (r) => r.items.map((i: any) => `${i.description} x${i.reservedQty - i.soldQty}`).join("; ")]], (r) => r.advancePaid)}
        {section("Returns", d?.returns, [["Return", (r) => r.returnNumber], ["Customer", (r) => r.customerName], ["Refund", (r) => money(r.totalRefund)], ["Status", (r) => <Badge v={r.status} />], ["Credit note", (r) => r.creditNoteNumber || "—"]], (r) => r.totalRefund)}
        {section("Installation pending", d?.installPending, [["Invoice", (r) => r.saleNumber], ["Customer", (r) => r.customerName], ["Delivery", (r) => <Badge v={r.deliveryStatus} />]])}
        {section("Units & serials", d?.serials, [["Model", (r) => r.product?.name], ["Indoor / Outdoor", (r) => `${r.indoorSerial} / ${r.outdoorSerial}`], ["Status", (r) => <Badge v={r.status} />], ["Location", (r) => r.location]])}
        {section("Warranty register", d?.warranties, [["Model", (r) => r.serial?.product?.name], ["Customer", (r) => r.customerName], ["Invoice", (r) => r.invoiceNumber], ["Ends", (r) => dmy(r.endDate)], ["Status", (r) => <Badge v={r.status} />]])}
        {section("X/Z sessions", d?.sessions, [["Session", (r) => r.sessionNumber], ["Cashier", (r) => r.cashierName], ["Sales", (r) => money(r.totalSalesAmount)], ["Status", (r) => <Badge v={r.status} />], ["Deposit", (r) => <Badge v={r.depositStatus} />]], (r) => r.totalSalesAmount)}
      </div>
    </div>
  );
}

function SettingsTab({ settings, flash, fail, reload }: any) {
  const can = useCan();
  const canEdit = can("pos.settings");
  const [form, setForm] = useState<any>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  // Seed once; an overview reload must never wipe unsaved edits (M29).
  // Re-seed only while the form is clean.
  useEffect(() => {
    if (settings && Object.keys(settings).length && !dirty) {
      setForm({ ...settings, locations: (settings.locations || []).join(", ") });
    }
  }, [JSON.stringify(settings)]); // eslint-disable-line
  if (!form) return <Card title="POS settings">Loading…</Card>;
  const set = (patch: any) => { setForm({ ...form, ...patch }); setDirty(true); };
  const num = (k: string, label: string, min = 0, max?: number) => (
    <Field label={label}><input type="number" min={min} max={max} step="any" disabled={!canEdit} className={inputCls} value={form[k] ?? ""} onChange={(e) => set({ [k]: e.target.value === "" ? "" : Number(e.target.value) })} /></Field>
  );
  const validate = (): string => {
    const pct = (k: string, label: string) => {
      const v = Number(form[k]);
      return form[k] === "" || !Number.isFinite(v) || v < 0 || v > 100 ? `${label} must be between 0 and 100 (blank is not zero)` : "";
    };
    const nonNeg = (k: string, label: string) => {
      const v = Number(form[k]);
      return form[k] === "" || !Number.isFinite(v) || v < 0 ? `${label} cannot be negative or blank` : "";
    };
    return pct("salesmanDiscountLimitPercent", "Salesman discount limit %")
      || pct("managerDiscountLimitPercent", "Manager discount limit %")
      || (Number(form.managerDiscountLimitPercent) < Number(form.salesmanDiscountLimitPercent) ? "Manager discount limit cannot be below the salesman limit" : "")
      || pct("goodsTaxRatePercent", "Goods sales tax %")
      || pct("installationTaxRatePercent", "Installation services tax %")
      || nonNeg("defaultCreditTermsDays", "Default credit terms (days)")
      || nonNeg("defaultWarrantyMonths", "Default warranty (months)")
      || nonNeg("varianceApprovalThreshold", "Cash variance approval threshold")
      || nonNeg("overdueBlockDays", "Overdue credit block after (days)")
      || (!String(form.locations || "").split(",").map((x: string) => x.trim()).filter(Boolean).length ? "At least one stock location / branch is required" : "")
      || (form.fbrMode === "integration" ? "FBR integration needs client FBR credentials first — keep Local or Manual mode until they are provided (no fake submission)" : "");
  };
  return (
    <Card title="POS policy settings (Head of Accounts / Manager) — setters, never hardcoded">
      {!canEdit && <div className="mb-3"><NeedPerm perm="pos.settings" action="change POS policy settings" /></div>}
      {dirty && canEdit && <p className="mb-3 text-sm font-semibold text-amber-700">Unsaved changes — reloads will not overwrite them; Save or discard before leaving.</p>}
      <fieldset disabled={!canEdit} className="min-w-0">
      <div className="grid gap-3 md:grid-cols-3">
        {num("salesmanDiscountLimitPercent", "Salesman discount limit %", 0, 100)}
        {num("managerDiscountLimitPercent", "Manager discount limit %", 0, 100)}
        {num("defaultCreditTermsDays", "Default credit terms (days)")}
        {num("defaultWarrantyMonths", "Default warranty (months)")}
        {num("goodsTaxRatePercent", "Goods sales tax % (FBR)", 0, 100)}
        {num("installationTaxRatePercent", "Installation services tax % (PRA)", 0, 100)}
        {num("varianceApprovalThreshold", "Cash variance approval threshold (PKR)")}
        {num("overdueBlockDays", "Overdue credit block after (days past due)")}
        <Field label="FBR mode">
          <SearchableSelect options={[
            { value: "local", label: "Local sequential number (until FBR credentials)" },
            { value: "manual", label: "Manual FBR number entry" },
            { value: "integration", label: "FBR integration (needs client credentials — blocked until provided)" },
          ]} value={form.fbrMode} onChange={(v: string) => set({ fbrMode: v })} />
        </Field>
        <Field label="FBR number prefix"><input className={inputCls} value={form.fbrPrefix || ""} onChange={(e) => set({ fbrPrefix: e.target.value })} /></Field>
        <Field label="Stock locations / branches (comma separated)"><input className={inputCls} value={form.locations} onChange={(e) => set({ locations: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.taxInclusiveDefault} onChange={(e) => set({ taxInclusiveDefault: e.target.checked })} /> Tax-inclusive by default (new quotation / sale)</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.requireOpenRegister} onChange={(e) => set({ requireOpenRegister: e.target.checked })} /> No sale on closed register</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.blockOverdueCredit} onChange={(e) => set({ blockOverdueCredit: e.target.checked })} /> Block overdue credit customers</label>
      </div>
      </fieldset>
      <p className="mt-3 text-sm text-amber-800">Branch is a location label on current production. When multi-branch merges, these locations align to branch entities and Cash in Hand – Counter becomes one account per branch. FBR/PRA live submission needs client credentials — documents, number field and print work now.</p>
      {canEdit && (
      <div className="mt-3 flex gap-2">
        <button className={btnCls} disabled={busy || !dirty} onClick={async () => {
          const err = validate();
          if (err) return fail(new Error(err));
          setBusy(true);
          try {
            await api("save_settings", { settings: { ...form, locations: String(form.locations).split(",").map((x: string) => x.trim()).filter(Boolean) } });
            setDirty(false);
            flash("POS settings saved"); reload();
          } catch (e) { fail(e); } finally { setBusy(false); }
        }}>{busy ? "Saving…" : "Save settings"}</button>
        {dirty && <button className={btn2Cls} disabled={busy} onClick={() => { setDirty(false); setForm({ ...settings, locations: (settings.locations || []).join(", ") }); }}>Discard changes</button>}
      </div>
      )}
    </Card>
  );
}
