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
import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { posSectionBySlug, posSlugForTab } from "@/components/pos/posSections";
import DateField from "@/components/ui/DateField";
import SearchableSelect from "@/components/ui/SearchableSelect";
import ConfirmDialog from "@/components/ui/ConfirmDialog";

const money = (n: any) => `PKR ${Number(n || 0).toLocaleString("en-PK", { maximumFractionDigits: 2 })}`;
const dmy = (d: any) => (d ? new Date(d).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" }) : "—");
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

const IDEMPOTENT_ACTIONS = new Set(["create_sale", "create_booking", "create_quotation", "record_recovery", "create_delivery", "create_return", "receive_return", "cancel_booking", "open_register", "close_register", "deposit_cash", "cash_drop", "card_settlement", "installation_extra", "register_serials"]);
async function api(action: string, body?: any) {
  // Idempotency-Key derived from action+payload: a double-click or retry of
  // the SAME submission replays the stored result instead of duplicating
  // the document; a changed payload is a new submission.
  let idemKey = "";
  if (body && IDEMPOTENT_ACTIONS.has(action)) {
    const text = JSON.stringify(body);
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    idemKey = `${action}-${h.toString(36)}-${text.length}`;
  }
  const res = body
    ? await fetch("/api/pos/flow", { method: "POST", headers: { "Content-Type": "application/json", ...(idemKey ? { "Idempotency-Key": idemKey } : {}) }, body: JSON.stringify({ action, ...body }) })
    : await fetch(`/api/pos/flow?action=${action}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function printDoc(title: string, html: string, refId?: string, number?: string) {
  api("print_log", { document: title, refId, number }).catch(() => null);
  const w = window.open("", "_blank", "width=800,height=900");
  if (!w) return;
  w.document.write(`<html><head><title>${title} ${number || ""}</title><style>body{font-family:Arial,sans-serif;padding:28px;color:#111}h1{font-size:20px;margin:0}h2{font-size:14px;color:#444}table{width:100%;border-collapse:collapse;margin:14px 0}td,th{border:1px solid #ccc;padding:7px;text-align:left;font-size:13px}.r{text-align:right}.tot{font-weight:bold;background:#f3f4f6}.sig{margin-top:44px;display:flex;justify-content:space-between}.sig div{border-top:1px solid #333;padding-top:6px;width:40%}</style></head><body>${html}<script>window.print()</script></body></html>`);
  w.document.close();
}

export default function PosHubWorkspace({ section }: { section: string }) {
  const router = useRouter();
  const meta = posSectionBySlug(section);
  const tab: string = meta?.tab || "overview";
  // Overview KPI cards navigate by old tab key -> section route.
  const goTab = (t: string) => router.push(`/pos/hub/${posSlugForTab(t)}`);
  const [msg, setMsg] = useState("");
  const [errMsg, setErrMsg] = useState("");
  const [overview, setOverview] = useState<any>(null);
  const [catalog, setCatalog] = useState<any>(null);
  const [lists, setLists] = useState<Record<string, any>>({});
  const settings = overview?.settings || catalog?.settings || {};
  const locations: string[] = settings.locations || ["Head Office Warehouse", "Counter"];

  const flash = (m: string) => { setMsg(m); setErrMsg(""); };
  const fail = (e: any) => { setErrMsg(e.message || String(e)); setMsg(""); };

  const loadOverview = useCallback(async () => { try { setOverview(await api("overview")); } catch (e) { fail(e); } }, []);
  const loadCatalog = useCallback(async () => { try { setCatalog(await api("catalog")); } catch (e) { fail(e); } }, []);
  const loadList = useCallback(async (action: string) => {
    try { const d = await api(action); setLists((s) => ({ ...s, [action]: d })); } catch (e) { fail(e); }
  }, []);

  useEffect(() => { loadOverview(); loadCatalog(); }, [loadOverview, loadCatalog]);
  useEffect(() => {
    const map: Record<string, string> = { bookings: "bookings", deliveries: "sales", serials: "serials", warranty: "warranties", returns: "returns", recoveries: "recoveries", approvals: "approvals", reports: "reports", sale: "bookings", quotation: "quotations" };
    if (map[tab]) loadList(map[tab]);
    if (tab === "deliveries" || tab === "returns") loadList("sales");
    if (tab === "overview") loadOverview();
  }, [tab, loadList, loadOverview]);

  const products = catalog?.products || [];
  const customers = catalog?.customers || [];
  const productOptions = products.map((p: any) => ({ value: p.id, label: `${p.name} (${p.sku}) — ${money(p.unitPrice)} · avail ${p.availableQty}${p.isSerialized ? " · serial" : ""}` }));
  const customerOptions = customers.map((c: any) => ({ value: c.id, label: `${c.name} — ${c.phone}${c.creditApproved ? ` · credit ${money(c.creditLimit)}` : ""}` }));

  return (
    <div className="min-h-screen bg-slate-50 p-4 md:p-6">
      <div className="mx-auto max-w-[1400px]">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-slate-900">{meta?.label || "AC Hub POS Flow"}</h1>
            <p className="text-sm text-slate-600">AC Hub POS Flow · Quotation → booking → sale → FBR invoice → delivery serials → installation → warranty → returns → recoveries → Z close. <Link className="text-blue-700 underline" href="/pos">Counter terminal</Link></p>
          </div>
          <div className={`rounded-xl border px-4 py-2 text-sm font-semibold ${overview?.session ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"}`}>
            {overview?.session ? `Shift open: ${overview.session.sessionNumber} · ${overview.session.cashierName} · float ${money(overview.session.openingFloat)}` : "Register closed — open shift before selling"}
          </div>
        </div>


        {msg && <div className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">{msg}</div>}
        {errMsg && <div className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">{errMsg}</div>}

        <div className="mt-4">
          {tab === "overview" && <Overview data={overview} go={goTab} />}
          {tab === "quotation" && <QuotationTab {...{ products, productOptions, customerOptions, customers, settings, locations, flash, fail, quotations: lists.quotations?.quotations || [], reload: () => { loadList("quotations"); loadCatalog(); }, loadCatalog }} />}
          {tab === "bookings" && <BookingsTab {...{ bookings: lists.bookings?.bookings || [], flash, fail, reload: () => loadList("bookings") }} />}
          {tab === "sale" && <SaleTab {...{ products, productOptions, customerOptions, customers, settings, locations, flash, fail, bookings: lists.bookings?.bookings || [], reload: () => { loadList("bookings"); loadCatalog(); loadOverview(); } }} />}
          {tab === "deliveries" && <DeliveriesTab {...{ sales: lists.sales?.sales || [], flash, fail, reload: () => loadList("sales") }} />}
          {tab === "serials" && <SerialsTab {...{ serials: lists.serials?.serials || [], productOptions, locations, flash, fail, reload: () => { loadList("serials"); loadCatalog(); } }} />}
          {tab === "warranty" && <WarrantyTab {...{ warranties: lists.warranties?.warranties || [], flash, fail, reload: () => loadList("warranties") }} />}
          {tab === "returns" && <ReturnsTab {...{ returns: lists.returns?.returns || [], sales: lists.sales?.sales || [], flash, fail, reload: () => { loadList("returns"); loadList("sales"); } }} />}
          {tab === "recoveries" && <RecoveriesTab {...{ data: lists.recoveries, flash, fail, reload: () => loadList("recoveries") }} />}
          {tab === "register" && <RegisterTab {...{ session: overview?.session, locations, flash, fail, reload: loadOverview }} />}
          {tab === "approvals" && <ApprovalsTab {...{ approvals: lists.approvals?.approvals || [], flash, fail, reload: () => { loadList("approvals"); loadOverview(); } }} />}
          {tab === "price" && <PriceTab {...{ products, customers, flash, fail, reload: loadCatalog }} />}
          {tab === "reports" && <ReportsTab {...{ data: lists.reports, flash, fail, reload: () => loadList("reports") }} />}
          {tab === "settings" && <SettingsTab {...{ settings, flash, fail, reload: loadOverview }} />}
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
const Td = ({ children, className = "", title }: any) => <td title={title} className={`border-b border-slate-100 px-2 py-2 align-top text-slate-800 ${className}`}>{children}</td>;
function Badge({ v }: any) {
  const tone = /approved|delivered|completed|active|available|deposited|installed/.test(String(v)) ? "bg-emerald-100 text-emerald-800"
    : /pending|reserved|partial|sold/.test(String(v)) ? "bg-amber-100 text-amber-800"
    : /rejected|cancelled|void|damaged|expired/.test(String(v)) ? "bg-red-100 text-red-800" : "bg-slate-100 text-slate-700";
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
  if (total <= pageSize) return <div className="mt-2 text-xs text-slate-500">{total} item(s)</div>;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      <button className={btn2Cls} disabled={page <= 0} onClick={() => setPage(page - 1)}>← Prev</button>
      <span className="text-slate-600">Page {page + 1} of {pages} · showing {page * pageSize + 1}–{Math.min(total, (page + 1) * pageSize)} of {total}</span>
      <button className={btn2Cls} disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next →</button>
    </div>
  );
}

function Overview({ data, go }: any) {
  const c = data?.counts || {};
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
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {cards.map(([label, value, tab]: any) => (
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
    setLines((s) => [...s, { productId: p.id, description: p.name, quantity: 1, unitPrice: p.unitPrice, discountAmount: 0, withInstallation: !!p.isSerialized, installationCharge: 0, isSerialized: p.isSerialized, minPrice: p.minPrice, availableQty: p.availableQty, unit: p.unit }]);
  };
  const addService = () => setLines((s) => [...s, { productId: null, description: "Installation kit / extra pipe (per foot)", quantity: 1, unitPrice: 0, discountAmount: 0, withInstallation: false, installationCharge: 0 }]);
  const update = (i: number, patch: any) => setLines((s) => s.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const remove = (i: number) => setLines((s) => s.filter((_, j) => j !== i));
  return { lines, setLines, addProduct, addService, update, remove };
}

function cartTotals(lines: any[], settings: any, taxInclusive: boolean, orderDiscountPercent: number) {
  const goodsGross = r2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
  const lineDiscount = r2(lines.reduce((s, l) => s + (Number(l.discountAmount) || 0), 0));
  const discount = r2(lineDiscount + ((goodsGross - lineDiscount) * orderDiscountPercent) / 100);
  const installation = r2(lines.reduce((s, l) => s + (l.withInstallation ? (Number(l.installationCharge) || 0) * l.quantity : 0), 0));
  const goodsNet = r2(goodsGross - discount);
  const gRate = Number(settings.goodsTaxRatePercent ?? 18), pRate = Number(settings.installationTaxRatePercent ?? 5);
  const goodsTax = taxInclusive ? r2(goodsNet - goodsNet / (1 + gRate / 100)) : r2((goodsNet * gRate) / 100);
  const praTax = taxInclusive ? r2(installation - installation / (1 + pRate / 100)) : r2((installation * pRate) / 100);
  const total = taxInclusive ? r2(goodsNet + installation) : r2(goodsNet + goodsTax + installation + praTax);
  return { goodsGross, discount, discountPercent: goodsGross ? r2((discount / goodsGross) * 100) : 0, installation, goodsTax, praTax, total };
}

function CartEditor({ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent }: any) {
  const t = cartTotals(cart.lines, settings, taxInclusive, orderDiscountPercent);
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-[320px] flex-1"><SearchableSelect options={productOptions} value="" onChange={(v: string) => cart.addProduct(v)} placeholder="Search / scan product to add…" clearable /></div>
        <button className={btn2Cls} onClick={cart.addService}>+ Service line (kit / pipe / charges)</button>
      </div>
      <Table head={["Item", "Qty", "Price", "Discount", "Installation?", "Install charge", "Line total", ""]}>
        {cart.lines.map((l: any, i: number) => (
          <tr key={i}>
            <Td><div className="font-medium">{l.description}</div>
              {l.productId && <div className="text-xs text-slate-500">avail {l.availableQty} {l.unit || ""}{l.minPrice > 0 ? ` · min ${money(l.minPrice)}` : ""}{l.isSerialized ? " · serial unit" : ""}</div>}
              {!l.productId && <input className={inputCls} value={l.description} onChange={(e) => cart.update(i, { description: e.target.value })} />}
              {l.productId && !(l.unitPrice > 0) && <div className="text-xs font-semibold text-red-600">PKR 0 — unsellable, set price list</div>}
            </Td>
            <Td><input type="number" className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={l.quantity} onChange={(e) => cart.update(i, { quantity: Number(e.target.value) })} /></Td>
            <Td><input type="number" className="w-28 rounded-lg border border-slate-300 px-2 py-1" value={l.unitPrice} onChange={(e) => cart.update(i, { unitPrice: Number(e.target.value) })} /></Td>
            <Td><input type="number" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={l.discountAmount} onChange={(e) => cart.update(i, { discountAmount: Number(e.target.value) })} /></Td>
            <Td><label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={!!l.withInstallation} onChange={(e) => cart.update(i, { withInstallation: e.target.checked })} /> With install</label></Td>
            <Td><input type="number" disabled={!l.withInstallation} className="w-28 rounded-lg border border-slate-300 px-2 py-1 disabled:bg-slate-100" value={l.installationCharge} onChange={(e) => cart.update(i, { installationCharge: Number(e.target.value) })} /></Td>
            <Td className="font-semibold">{money(l.quantity * l.unitPrice - (Number(l.discountAmount) || 0) + (l.withInstallation ? l.installationCharge * l.quantity : 0))}</Td>
            <Td><button className="text-red-600" onClick={() => cart.remove(i)}>Remove</button></Td>
          </tr>
        ))}
        {!cart.lines.length && <tr><Td>No lines yet — search a product above.</Td></tr>}
      </Table>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <Field label="Order discount %"><input type="number" className="w-28 rounded-lg border border-slate-300 px-2 py-1" value={orderDiscountPercent} onChange={(e) => setOrderDiscountPercent(Number(e.target.value))} /></Field>
        <div className="text-right text-sm text-slate-700">
          <div>Goods {money(t.goodsGross)} · Discount {money(t.discount)} ({t.discountPercent}%) · Installation {money(t.installation)}</div>
          <div>Sales tax {money(t.goodsTax)} · PRA services tax {money(t.praTax)} {taxInclusive ? "(included in price)" : "(added)"}</div>
          <div className="text-lg font-bold text-slate-900">Total {money(t.total)}</div>
          {t.discountPercent > Number(settings.salesmanDiscountLimitPercent ?? 5) && <div className="font-semibold text-amber-700">Discount above salesman limit {settings.salesmanDiscountLimitPercent}% — Manager approval required</div>}
        </div>
      </div>
    </div>
  );
}

function CustomerPicker({ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog }: any) {
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState<any>({ name: "", phone: "", addressText: "", cnic: "", ntnNumber: "", taxInclusive: false });
  const customer = customers.find((c: any) => c.id === customerId);
  return (
    <div>
      <div className="flex gap-2">
        <div className="flex-1"><SearchableSelect options={customerOptions} value={customerId} onChange={setCustomerId} placeholder="Search customer (name / phone)…" clearable /></div>
        <button className={btn2Cls} onClick={() => setShowNew(!showNew)}>New customer</button>
      </div>
      {customer && <div className="mt-2 text-sm text-slate-600">{customer.name} · {customer.phone} · {customer.addressText}{customer.cnic ? ` · CNIC ${customer.cnic}` : ""}{customer.ntnNumber ? ` · NTN ${customer.ntnNumber}` : ""}{customer.creditApproved ? ` · Credit approved ${money(customer.creditLimit)} / ${customer.creditTermsDays} days` : " · No credit"}{customer.taxInclusive ? " · Tax-inclusive prices" : ""}</div>}
      {showNew && (
        <div className="mt-3 grid grid-cols-2 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-3 md:grid-cols-3">
          {[["name", "Name *"], ["phone", "Phone *"], ["addressText", "Address"], ["cnic", "CNIC (tax invoice)"], ["ntnNumber", "NTN"]].map(([k, label]) => (
            <Field key={k} label={label}><input className={inputCls} value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} /></Field>
          ))}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.taxInclusive} onChange={(e) => setForm({ ...form, taxInclusive: e.target.checked })} /> Prices tax-inclusive</label>
          <button className={btnCls} onClick={async () => {
            try { const d = await api("upsert_customer", form); flash(`Customer ${d.customer.name} created`); setShowNew(false); await loadCatalog(); setCustomerId(d.customer.id); }
            catch (e) { fail(e); }
          }}>Create customer</button>
        </div>
      )}
    </div>
  );
}

function QuotationTab({ products, productOptions, customerOptions, customers, settings, locations, flash, fail, quotations, reload, loadCatalog }: any) {
  const cart = useCart(products);
  const [customerId, setCustomerId] = useState("");
  const [branch, setBranch] = useState(locations[0] || "");
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [orderDiscountPercent, setOrderDiscountPercent] = useState(0);
  const [validUntil, setValidUntil] = useState("");
  const [notes, setNotes] = useState("");
  const customer = customers.find((c: any) => c.id === customerId);
  useEffect(() => { if (customer) setTaxInclusive(!!customer.taxInclusive); }, [customerId]); // eslint-disable-line
  return (
    <div className="space-y-4">
      <Card title="New quotation (Salesman)">
        <div className="grid gap-3 md:grid-cols-3">
          <div className="md:col-span-2"><Field label="Customer"><CustomerPicker {...{ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog }} /></Field></div>
          <Field label="Branch / location"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          <Field label="Valid until (DD/MM/YYYY)"><DateField value={validUntil} onChange={(e: any) => setValidUntil(e.target.value)} className={inputCls} /></Field>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} /> Tax-inclusive prices</label>
          <Field label="Notes"><input className={inputCls} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        </div>
        <div className="mt-4"><CartEditor {...{ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent }} /></div>
        <button className={`${btnCls} mt-4`} onClick={async () => {
          try {
            const d = await api("create_quotation", { customerId, branch, taxInclusive, orderDiscountPercent, validUntil: validUntil || null, notes, items: cart.lines });
            flash(`Quotation ${d.quotation.quotationNumber} ${d.needsApproval ? "sent to Manager for approval" : "approved"} — ${money(d.quotation.totalAmount)}`);
            cart.setLines([]); reload();
          } catch (e) { fail(e); }
        }}>Create quotation</button>
      </Card>
      <Card title="Quotations">
        <Table head={["Number", "Customer", "Salesman", "Total", "Discount", "Status", "Valid until", ""]}>
          {quotations.map((q: any) => (
            <tr key={q.id}><Td className="font-semibold">{q.quotationNumber}</Td><Td>{q.customerName}</Td><Td>{q.salesmanName}</Td><Td>{money(q.totalAmount)}</Td><Td>{money(q.discountAmount)} ({q.discountPercent}%)</Td><Td><Badge v={q.status} /></Td><Td>{dmy(q.validUntil)}</Td>
              <Td><button className={btn2Cls} onClick={() => printDoc("Quotation", `<h1>Workman Services — Quotation</h1><h2>${q.quotationNumber} · ${dmy(q.createdAt)} · ${q.branch || ""}</h2><p>Customer: ${q.customerName}<br/>Salesman: ${q.salesmanName || ""}</p><table><tr><th>Item</th><th>Qty</th><th>Price</th><th>Install</th></tr>${q.items.map((i: any) => `<tr><td>${i.description}</td><td>${i.quantity}</td><td class="r">${money(i.unitPrice)}</td><td>${i.withInstallation ? money(i.installationCharge) : "Without installation"}</td></tr>`).join("")}</table><p>Discount ${money(q.discountAmount)} · Tax ${money(q.taxAmount)} · <b>Total ${money(q.totalAmount)}</b></p>`, q.id, q.quotationNumber)}>Print</button></Td></tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}

function BookingsTab({ bookings, flash, fail, reload }: any) {
  const [advance, setAdvance] = useState<Record<string, any>>({});
  const [cancelTarget, setCancelTarget] = useState<any>(null);
  const [cancelling, setCancelling] = useState(false);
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
          if (!cancelTarget) return;
          setCancelling(true);
          try {
            await api("cancel_booking", { bookingId: cancelTarget.id });
            flash(`Booking ${cancelTarget.bookingNumber} cancelled, reserved units released`);
            setCancelTarget(null);
            reload();
          } catch (e) { fail(e); } finally { setCancelling(false); }
        }}
      />
      <p className="mb-3 text-sm text-slate-600">Create a booking from the Sale tab (booking mode) or convert an approved quotation there. Reserved units cannot be sold to another customer.</p>
      <Table head={["Booking", "Customer", "Salesman", "Total", "Advance paid", "Adjusted", "Status", "Delivery", "Items", ""]}>
        {bookings.map((b: any) => (
          <tr key={b.id}><Td className="font-semibold">{b.bookingNumber}</Td><Td>{b.customerName}</Td><Td>{b.salesmanName}</Td><Td>{money(b.totalAmount)}</Td><Td>{money(b.advancePaid)}</Td><Td>{money(b.advanceAdjusted)}</Td><Td><Badge v={b.status} /></Td><Td>{dmy(b.deliveryDate)}</Td>
            <Td>{b.items.map((i: any) => `${i.description} x${i.quantity} (reserved ${i.reservedQty}, sold ${i.soldQty})`).join("; ")}</Td>
            <Td>{["reserved", "partially_sold"].includes(b.status) && <button className={btn2Cls} onClick={() => setCancelTarget(b)}>Cancel</button>}</Td></tr>
        ))}
        {!bookings.length && <tr><Td>No bookings yet.</Td></tr>}
      </Table>
      <div className="hidden">{JSON.stringify(advance)}</div>
    </Card>
  );
}

function PaymentsEditor({ payments, setPayments, label }: any) {
  const update = (i: number, patch: any) => setPayments(payments.map((p: any, j: number) => (j === i ? { ...p, ...patch } : p)));
  return (
    <div>
      <div className="mb-2 text-sm font-bold text-slate-800">{label}</div>
      {payments.map((p: any, i: number) => (
        <div key={i} className="mb-2 grid grid-cols-2 gap-2 md:grid-cols-6">
          <SearchableSelect options={["cash", "card", "bank", "cheque"]} value={p.method} onChange={(v: string) => update(i, { method: v })} />
          <input type="number" placeholder="Amount" className={inputCls} value={p.amount} onChange={(e) => update(i, { amount: Number(e.target.value) })} />
          <input placeholder={p.method === "cheque" ? "Cheque no." : p.method === "bank" ? "Transfer reference" : p.method === "card" ? "Card ref / last 4" : "Reference"} className={inputCls} value={p.reference || ""} onChange={(e) => update(i, { reference: e.target.value })} />
          <input placeholder="Bank name" className={inputCls} value={p.bankName || ""} onChange={(e) => update(i, { bankName: e.target.value })} />
          {p.method === "cheque" ? <DateField value={p.chequeDate || ""} onChange={(e: any) => update(i, { chequeDate: e.target.value })} className={inputCls} /> : <span />}
          <button className="text-left text-red-600" onClick={() => setPayments(payments.filter((_: any, j: number) => j !== i))}>Remove</button>
        </div>
      ))}
      <button className={btn2Cls} onClick={() => setPayments([...payments, { method: "cash", amount: 0, reference: "", bankName: "" }])}>+ Add split payment</button>
      <span className="ml-3 text-sm font-semibold">Paid now: {money(payments.reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0))}</span>
    </div>
  );
}

function invoiceHtml(sale: any, customer: any) {
  return `<h1>Workman Services — FBR Sales Tax Invoice</h1>
  <h2>Invoice ${sale.saleNumber} · FBR Invoice No: ${sale.fbrInvoiceNumber || "— (manual entry pending)"} · ${dmy(sale.createdAt)} · ${sale.branch || ""}</h2>
  <p>Customer: ${sale.customerName}${customer?.cnic ? `<br/>CNIC: ${customer.cnic}` : ""}${customer?.ntnNumber ? `<br/>NTN: ${customer.ntnNumber}` : ""}<br/>Salesman: ${sale.salesmanName || ""} · Cashier: ${sale.cashierName || ""}</p>
  <table><tr><th>Item</th><th>Qty</th><th>Price</th><th>Discount</th><th>Installation</th></tr>
  ${sale.items.map((i: any) => `<tr><td>${i.description || i.product?.name || ""}</td><td>${i.quantity}</td><td class="r">${money(i.unitPrice)}</td><td class="r">${money(i.discountAmount)}</td><td>${i.withInstallation ? `With installation ${money(i.installationCharge)}` : "Without installation"}</td></tr>`).join("")}
  ${sale.installationTotal > 0 ? `<tr><td>Installation service (separate service line)</td><td></td><td></td><td></td><td class="r">${money(sale.installationTotal)}</td></tr>` : ""}
  <tr class="tot"><td colspan="4">Discount ${money(sale.discountAmount)} · Sales tax / PRA ${money(sale.taxAmount)} ${sale.taxInclusive ? "(inclusive)" : "(exclusive)"}</td><td class="r">Total ${money(sale.totalAmount)}</td></tr></table>
  <p>Paid ${money(sale.amountPaid)} · Balance due ${money(sale.balanceDue)}${sale.dueDate ? ` by ${dmy(sale.dueDate)}` : ""}</p>
  <p style="font-size:12px;color:#555">Customer copy. Posted invoices are not edited; corrections are by return / FBR credit note only.</p>`;
}

function SaleTab({ products, productOptions, customerOptions, customers, settings, locations, flash, fail, bookings, reload }: any) {
  const cart = useCart(products);
  const [mode, setMode] = useState<"sale" | "booking">("sale");
  const [customerId, setCustomerId] = useState("");
  const [branch, setBranch] = useState(locations[0] || "");
  const [taxInclusive, setTaxInclusive] = useState(false);
  const [orderDiscountPercent, setOrderDiscountPercent] = useState(0);
  const [payments, setPayments] = useState<any[]>([{ method: "cash", amount: 0, reference: "", bankName: "" }]);
  const [bookingId, setBookingId] = useState("");
  const [quotationId, setQuotationId] = useState("");
  const [deliveryDate, setDeliveryDate] = useState("");
  const [allowShortfall, setAllowShortfall] = useState(false);
  const [managerOverride, setManagerOverride] = useState(false);
  const [approvalId, setApprovalId] = useState("");
  const [fbrInvoiceNumber, setFbrInvoiceNumber] = useState("");
  const [lastSale, setLastSale] = useState<any>(null);
  const customer = customers.find((c: any) => c.id === customerId);
  const booking = bookings.find((b: any) => b.id === bookingId);
  useEffect(() => { if (customer) setTaxInclusive(!!customer.taxInclusive); }, [customerId]); // eslint-disable-line
  const t = cartTotals(cart.lines, settings, taxInclusive, orderDiscountPercent);
  const paidNow = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const advanceAvailable = booking ? r2(booking.advancePaid - booking.advanceAdjusted) : 0;
  const balance = r2(t.total - paidNow - Math.min(advanceAvailable, t.total));

  const loadBooking = (id: string) => {
    setBookingId(id);
    const b = bookings.find((x: any) => x.id === id);
    if (!b) return;
    setCustomerId(b.customerId); setBranch(b.branch || branch); setTaxInclusive(!!b.taxInclusive);
    cart.setLines(b.items.filter((i: any) => i.quantity > i.soldQty).map((i: any) => {
      const p = products.find((x: any) => x.id === i.productId);
      return { productId: i.productId, description: i.description, quantity: i.quantity - i.soldQty, unitPrice: i.unitPrice, discountAmount: i.discountAmount, withInstallation: i.withInstallation, installationCharge: i.installationCharge, isSerialized: p?.isSerialized, minPrice: p?.minPrice, availableQty: p?.availableQty, unit: p?.unit };
    }));
  };

  return (
    <div className="space-y-4">
      <Card title={mode === "sale" ? "Sale & payment (Cashier / Salesman)" : "Booking — advance + reserve units"}>
        <div className="mb-3 flex gap-2">
          <button className={mode === "sale" ? btnCls : btn2Cls} onClick={() => setMode("sale")}>Sale / Invoice</button>
          <button className={mode === "booking" ? btnCls : btn2Cls} onClick={() => setMode("booking")}>Booking (advance + reserve)</button>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          <div className="md:col-span-2"><Field label="Customer"><CustomerPicker {...{ customers, customerOptions, customerId, setCustomerId, flash, fail, loadCatalog: reload }} /></Field></div>
          <Field label="Branch / location"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          {mode === "sale" && <Field label="Pull booking (optional)"><SearchableSelect options={bookings.filter((b: any) => ["reserved", "partially_sold"].includes(b.status)).map((b: any) => ({ value: b.id, label: `${b.bookingNumber} — ${b.customerName} · advance ${money(b.advancePaid - b.advanceAdjusted)}` }))} value={bookingId} onChange={loadBooking} placeholder="Walk-in sale" clearable /></Field>}
          {mode === "booking" && <>
            <Field label="Approved quotation no. / ID (optional)"><input className={inputCls} value={quotationId} onChange={(e) => setQuotationId(e.target.value)} placeholder="Quotation ID from Quotations tab" /></Field>
            <Field label="Expected delivery (DD/MM/YYYY)"><DateField value={deliveryDate} onChange={(e: any) => setDeliveryDate(e.target.value)} className={inputCls} /></Field>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={allowShortfall} onChange={(e) => setAllowShortfall(e.target.checked)} /> Reserve against open PO (stock shortfall)</label>
          </>}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} /> Tax-inclusive prices</label>
          {mode === "sale" && <Field label="FBR invoice number (manual mode only)"><input className={inputCls} value={fbrInvoiceNumber} onChange={(e) => setFbrInvoiceNumber(e.target.value)} placeholder={settings.fbrMode === "manual" ? "Type FBR number" : "Auto local number"} /></Field>}
        </div>
        <div className="mt-4"><CartEditor {...{ cart, productOptions, settings, taxInclusive, orderDiscountPercent, setOrderDiscountPercent }} /></div>
        <div className="mt-4 border-t border-slate-200 pt-4">
          <PaymentsEditor payments={payments} setPayments={setPayments} label={mode === "booking" ? "Advance payment" : "Payment — cash / card / bank / cheque / split"} />
          {mode === "sale" && <div className="mt-2 text-sm text-slate-700">Booking advance to adjust: <b>{money(Math.min(advanceAvailable, t.total))}</b> · Balance after payment: <b className={balance > 0 ? "text-amber-700" : "text-emerald-700"}>{money(balance)}</b>{balance > 0 ? " (credit — approved customers within limit only)" : ""}</div>}
        </div>
        {mode === "sale" && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" checked={managerOverride} onChange={(e) => setManagerOverride(e.target.checked)} /> Manager override (discount / below-min / credit)</label>
            <input className="w-72 rounded-lg border border-slate-300 px-2 py-1" placeholder="Approved approval ID (from Approvals)" value={approvalId} onChange={(e) => setApprovalId(e.target.value)} />
            <button className={btn2Cls} onClick={async () => {
              try {
                const d = await api("request_approval", { type: balance > 0 ? "credit" : "discount", customerId: customerId || null, refNumber: customer?.name || "Walk-in", amount: balance > 0 ? Math.max(balance, t.discount) : t.discount, percent: t.discountPercent, reason: `Sale draft total ${money(t.total)}, discount ${t.discountPercent}%, credit balance ${money(Math.max(0, balance))}` });
                flash(`Approval requested: ${d.approval.id} — Manager approves in Approvals tab, then paste the ID here`);
                setApprovalId(d.approval.id);
              } catch (e) { fail(e); }
            }}>Request Manager approval</button>
          </div>
        )}
        <button className={`${btnCls} mt-4`} onClick={async () => {
          try {
            if (mode === "booking") {
              const d = await api("create_booking", { customerId, quotationId: quotationId || null, branch, taxInclusive, orderDiscountPercent, deliveryDate: deliveryDate || null, allowShortfall, items: cart.lines, advances: payments });
              flash(`Booking ${d.booking.bookingNumber} reserved — advance ${money(d.booking.advancePaid)} of ${money(d.booking.totalAmount)}`);
            } else {
              const d = await api("create_sale", { customerId: customerId || null, bookingId: bookingId || null, branch, taxInclusive, orderDiscountPercent, items: cart.lines, payments, managerOverride, approvalId: approvalId || null, fbrInvoiceNumber: fbrInvoiceNumber || null });
              setLastSale(d.sale);
              flash(`Invoice ${d.sale.saleNumber} · FBR ${d.sale.fbrInvoiceNumber || "manual pending"} · ${money(d.sale.totalAmount)} · balance ${money(d.sale.balanceDue)}`);
            }
            cart.setLines([]); setPayments([{ method: "cash", amount: 0, reference: "", bankName: "" }]); reload();
          } catch (e) { fail(e); }
        }}>{mode === "booking" ? "Create booking + take advance" : "Complete sale & post invoice"}</button>
        {lastSale && <button className={`${btn2Cls} ml-2`} onClick={() => printDoc("FBR Invoice", invoiceHtml(lastSale, customer), lastSale.id, lastSale.saleNumber)}>Print FBR invoice {lastSale.saleNumber}</button>}
      </Card>
    </div>
  );
}

function DeliveriesTab({ sales, flash, fail, reload }: any) {
  const [saleId, setSaleId] = useState("");
  const [pairs, setPairs] = useState<Record<string, any[]>>({});
  const [driverName, setDriverName] = useState("");
  const [vehicleNumber, setVehicleNumber] = useState("");
  const [signatureName, setSignatureName] = useState("");
  const [lastDelivery, setLastDelivery] = useState<any>(null);
  const sale = sales.find((s: any) => s.id === saleId);
  const pending = sales.filter((s: any) => ["pending", "partial"].includes(s.deliveryStatus));
  return (
    <div className="space-y-4">
      <Card title="Delivery note + gate pass (AC Warehouse Head)">
        <p className="mb-3 text-sm text-slate-600">Scan indoor + outdoor serials for every AC unit — no unit leaves the warehouse without serials and a gate pass. Delivery auto-registers warranty and creates the installation job for lines sold with installation.</p>
        <Field label="Invoice awaiting delivery">
          <SearchableSelect options={pending.map((s: any) => ({ value: s.id, label: `${s.saleNumber} — ${s.customerName} · ${money(s.totalAmount)} · ${s.deliveryStatus}` }))} value={saleId} onChange={setSaleId} placeholder="Select invoice…" />
        </Field>
        {sale && (
          <div className="mt-3">
            <Table head={["Item", "Sold", "With installation", "Indoor / outdoor serial pairs (one row per unit)"]}>
              {sale.items.filter((i: any) => i.productId).map((i: any) => (
                <tr key={i.id}><Td className="font-medium">{i.description || i.product?.name}</Td><Td>{i.quantity}</Td><Td>{i.withInstallation ? "Yes" : "No"}</Td>
                  <Td>{i.product?.isSerialized ? Array.from({ length: Math.floor(i.quantity) }).map((_, k) => (
                    <div key={k} className="mb-1 flex gap-2">
                      <input placeholder="Indoor serial" className={inputCls} value={pairs[i.id]?.[k]?.indoorSerial || ""} onChange={(e) => { const arr = [...(pairs[i.id] || [])]; arr[k] = { ...(arr[k] || {}), indoorSerial: e.target.value }; setPairs({ ...pairs, [i.id]: arr }); }} />
                      <input placeholder="Outdoor serial" className={inputCls} value={pairs[i.id]?.[k]?.outdoorSerial || ""} onChange={(e) => { const arr = [...(pairs[i.id] || [])]; arr[k] = { ...(arr[k] || {}), outdoorSerial: e.target.value }; setPairs({ ...pairs, [i.id]: arr }); }} />
                    </div>
                  )) : <span className="text-slate-500">Counter item — no serials</span>}</Td></tr>
              ))}
            </Table>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              <Field label="Driver name"><input className={inputCls} value={driverName} onChange={(e) => setDriverName(e.target.value)} /></Field>
              <Field label="Vehicle number"><input className={inputCls} value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value)} /></Field>
              <Field label="Received / signed by (customer or driver)"><input className={inputCls} value={signatureName} onChange={(e) => setSignatureName(e.target.value)} /></Field>
            </div>
            <button className={`${btnCls} mt-4`} onClick={async () => {
              try {
                const items = sale.items.filter((i: any) => i.productId).map((i: any) => ({ saleItemId: i.id, quantity: i.quantity, serialPairs: (pairs[i.id] || []).filter((p: any) => p?.indoorSerial || p?.outdoorSerial) }));
                const d = await api("create_delivery", { saleId, items, driverName, vehicleNumber, signatureName });
                setLastDelivery({ ...d.delivery, sale });
                flash(`Delivery ${d.delivery.deliveryNumber} · Gate pass ${d.delivery.gatePassNumber}${d.job ? ` · Installation job ${d.job.jobNumber} created for Dispatcher` : ""} · Warranty registered`);
                reload();
              } catch (e) { fail(e); }
            }}>Issue delivery note + gate pass</button>
            {lastDelivery && <button className={`${btn2Cls} ml-2`} onClick={() => printDoc("Delivery Note / Gate Pass", `<h1>Workman Services — Delivery Note & Gate Pass</h1><h2>${lastDelivery.deliveryNumber} · Gate Pass ${lastDelivery.gatePassNumber} · Invoice ${lastDelivery.sale.saleNumber}</h2><p>Customer: ${lastDelivery.customerName}<br/>Driver: ${lastDelivery.driverName || ""} · Vehicle: ${lastDelivery.vehicleNumber || ""}</p><table><tr><th>Item</th><th>Qty</th><th>Indoor serial</th><th>Outdoor serial</th></tr>${lastDelivery.items.map((i: any) => `<tr><td>${i.description}</td><td>${i.quantity}</td><td>${i.indoorSerial || "—"}</td><td>${i.outdoorSerial || "—"}</td></tr>`).join("")}</table><div class="sig"><div>Warehouse Incharge</div><div>Received by: ${lastDelivery.signatureName || ""} (signature)</div></div>`, lastDelivery.id, lastDelivery.deliveryNumber)}>Print delivery + gate pass</button>}
          </div>
        )}
      </Card>
      <Card title="Invoices">
        <Table head={["Invoice", "FBR no.", "Customer", "Salesman", "Total", "Balance", "Delivery", ""]}>
          {sales.slice(0, 30).map((s: any) => (
            <tr key={s.id}><Td className="font-semibold">{s.saleNumber}</Td><Td>{s.fbrInvoiceNumber || "—"}</Td><Td>{s.customerName}</Td><Td>{s.salesmanName}</Td><Td>{money(s.totalAmount)}</Td><Td>{money(s.balanceDue)}</Td><Td><Badge v={s.deliveryStatus} /></Td>
              <Td><button className={btn2Cls} onClick={() => printDoc("FBR Invoice", invoiceHtml(s, null), s.id, s.saleNumber)}>Print invoice</button></Td></tr>
          ))}
        </Table>
      </Card>
    </div>
  );
}

function SerialsTab({ serials, productOptions, locations, flash, fail, reload }: any) {
  const [productId, setProductId] = useState("");
  const [location, setLocation] = useState(locations[0] || "");
  const [grnId, setGrnId] = useState("");
  const [addToStock, setAddToStock] = useState(false);
  const [pairsText, setPairsText] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const filtered = serials.filter((s: any) => !q || `${s.indoorSerial} ${s.outdoorSerial} ${s.customerName || ""} ${s.product?.name}`.toLowerCase().includes(q.toLowerCase()));
  const pageRows = filtered.slice(page * 50, page * 50 + 50);
  const byLocation: Record<string, number> = {};
  for (const s of serials) byLocation[`${s.location} · ${s.status}`] = (byLocation[`${s.location} · ${s.status}`] || 0) + 1;
  return (
    <div className="space-y-4">
      <Card title="Register serials at GRN (indoor + outdoor pair = one unit)">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="AC model / product"><SearchableSelect options={productOptions} value={productId} onChange={setProductId} placeholder="Select model…" /></Field>
          <Field label="Stock location"><SearchableSelect options={locations} value={location} onChange={setLocation} /></Field>
          <Field label="GRN reference (optional)"><input className={inputCls} value={grnId} onChange={(e) => setGrnId(e.target.value)} placeholder="GRN id / number" /></Field>
        </div>
        <Field label="Serial pairs — one per line: indoor,outdoor">
          <textarea className={`${inputCls} mt-2 h-28 font-mono`} value={pairsText} onChange={(e) => setPairsText(e.target.value)} placeholder={"IND-1001,OUT-2001\nIND-1002,OUT-2002"} />
        </Field>
        <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={addToStock} onChange={(e) => setAddToStock(e.target.checked)} /> Also add to stock against the GRN above (only if procurement GRN did not already stock these units; GRN ID required)</label>
        <button className={`${btnCls} mt-3`} onClick={async () => {
          try {
            const pairs = pairsText.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const [indoorSerial, outdoorSerial] = l.split(/[,\t ]+/); return { indoorSerial, outdoorSerial }; });
            const d = await api("register_serials", { productId, location, grnId: grnId || null, addToStock, pairs });
            flash(`${d.serials.length} unit(s) registered as available at ${location}`); setPairsText(""); reload();
          } catch (e) { fail(e); }
        }}>Register units</button>
      </Card>
      <Card title="Serial register & stock by location">
        <div className="mb-3 flex flex-wrap gap-2 text-sm">{Object.entries(byLocation).map(([k, v]) => <span key={k} className="rounded-full bg-slate-100 px-3 py-1 font-medium">{k}: {v}</span>)}</div>
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search serial / customer / model…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        <Table head={["Model", "Indoor", "Outdoor", "Status", "Location", "Customer", "Delivered", "Installed", "Transfer to"]}>
          {pageRows.map((s: any) => (
            <tr key={s.id}><Td className="max-w-[200px] truncate font-medium" title={s.product?.name}>{s.product?.name}</Td><Td className="whitespace-nowrap font-mono text-xs">{s.indoorSerial}</Td><Td className="whitespace-nowrap font-mono text-xs">{s.outdoorSerial}</Td><Td><Badge v={s.status} /></Td><Td>{s.location}</Td><Td>{s.customerName || "—"}</Td><Td>{dmy(s.deliveredAt)}</Td><Td>{dmy(s.installedAt)}</Td>
              <Td className="min-w-[150px]">{["available", "reserved"].includes(s.status) && <SearchableSelect options={locations} value="" placeholder="Transfer…" onChange={async (v: string) => { try { await api("transfer_serial", { serialId: s.id, toLocation: v }); flash(`Unit transferred to ${v} (transfer, not sale)`); reload(); } catch (e) { fail(e); } }} />}</Td></tr>
          ))}
          {!filtered.length && <tr><Td>No serial units yet — register GRN pairs above. Opening stock/serials are client data, not invented.</Td></tr>}
        </Table>
        <Pager page={page} setPage={setPage} total={filtered.length} pageSize={50} />
      </Card>
    </div>
  );
}

function WarrantyTab({ warranties, flash, fail, reload }: any) {
  const [q, setQ] = useState("");
  const [lookup, setLookup] = useState<any>(null);
  const [claim, setClaim] = useState<any>({ warrantyId: "", partDescription: "", quantity: 1, claimedAmount: 0 });
  const [extra, setExtra] = useState<any>({ jobId: "", saleId: "", description: "Extra copper pipe (per foot)", quantity: 1, unitRate: 0 });
  return (
    <div className="space-y-4">
      <Card title="Warranty lookup by serial (complaint desk / Feedback)">
        <div className="flex gap-2">
          <input className={`${inputCls} max-w-md`} placeholder="Indoor or outdoor serial…" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className={btnCls} onClick={async () => { try { setLookup(await api(`warranty_lookup&q=${encodeURIComponent(q)}`)); } catch (e) { fail(e); } }}>Look up</button>
          <button className={btn2Cls} onClick={async () => { try { const d = await api("sync_installation", {}); flash(`Installation sync: ${d.updated} unit(s) marked Installed`); reload(); } catch (e) { fail(e); } }}>Sync installed units</button>
        </div>
        {lookup && (lookup.found ? (
          <div className="mt-3 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
            <b>{lookup.serial.product?.name}</b> · {lookup.serial.indoorSerial} / {lookup.serial.outdoorSerial} · <Badge v={lookup.serial.status} /> · Customer {lookup.serial.customerName || "—"}
            <div className={`mt-1 font-bold ${lookup.inWarranty ? "text-emerald-700" : "text-red-700"}`}>{lookup.inWarranty ? `IN WARRANTY until ${dmy(lookup.serial.warranty?.endDate)}` : "OUT OF WARRANTY"}</div>
            {lookup.serial.warranty && <div>Invoice {lookup.serial.warranty.invoiceNumber} · Installation job {lookup.serial.warranty.installationJobId || "—"}</div>}
            <div className="mt-2 flex gap-2">
              <button className={btnCls} onClick={async () => { try { const d = await api("create_complaint_job", { serial: q }); flash(`Complaint job ${d.job.jobNumber} created (${d.inWarranty ? "in" : "out of"} warranty) — Dispatcher assigns`); } catch (e) { fail(e); } }}>Create complaint job</button>
              {lookup.serial.warranty?.installationJobId && <button className={btn2Cls} onClick={async () => { try { await api("log_feedback", { jobId: lookup.serial.warranty.installationJobId, outcome: "approved", remarks: "Feedback call after delivery/installation" }); flash("Feedback call logged"); } catch (e) { fail(e); } }}>Log feedback call</button>}
            </div>
          </div>
        ) : <div className="mt-3 text-sm text-red-700">Serial not found in register.</div>)}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Parts claim log (Midea brand claim)">
          <div className="grid gap-3">
            <Field label="Warranty"><SearchableSelect options={warranties.map((w: any) => ({ value: w.id, label: `${w.serial?.product?.name} ${w.serial?.indoorSerial} — ${w.customerName || ""}` }))} value={claim.warrantyId} onChange={(v: string) => setClaim({ ...claim, warrantyId: v })} placeholder="Select warranty…" /></Field>
            <Field label="Part replaced under warranty"><input className={inputCls} value={claim.partDescription} onChange={(e) => setClaim({ ...claim, partDescription: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Qty"><input type="number" className={inputCls} value={claim.quantity} onChange={(e) => setClaim({ ...claim, quantity: Number(e.target.value) })} /></Field>
              <Field label="Claim amount"><input type="number" className={inputCls} value={claim.claimedAmount} onChange={(e) => setClaim({ ...claim, claimedAmount: Number(e.target.value) })} /></Field>
            </div>
            <button className={btnCls} onClick={async () => { try { await api("warranty_claim", claim); flash("Warranty part claim logged for brand claim"); reload(); } catch (e) { fail(e); } }}>Log claim</button>
          </div>
        </Card>
        <Card title="Installation extras (bill to customer)">
          <div className="grid gap-3">
            <Field label="Installation job ID (from Jobs / warranty register)"><input className={inputCls} value={extra.jobId} onChange={(e) => setExtra({ ...extra, jobId: e.target.value })} /></Field>
            <Field label="Original invoice ID (extra bills as a supplementary invoice)"><input className={inputCls} value={extra.saleId} onChange={(e) => setExtra({ ...extra, saleId: e.target.value })} /></Field>
            <Field label="Extra (pipe / holes / brazing)"><input className={inputCls} value={extra.description} onChange={(e) => setExtra({ ...extra, description: e.target.value })} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Qty / feet"><input type="number" className={inputCls} value={extra.quantity} onChange={(e) => setExtra({ ...extra, quantity: Number(e.target.value) })} /></Field>
              <Field label="Rate"><input type="number" className={inputCls} value={extra.unitRate} onChange={(e) => setExtra({ ...extra, unitRate: Number(e.target.value) })} /></Field>
            </div>
            <button className={btnCls} onClick={async () => { try { const d = await api("installation_extra", extra); flash(`Extra billed ${money(d.billed)} incl. PRA tax as supplementary invoice ${d.supplementarySaleNumber}`); } catch (e) { fail(e); } }}>Add extra & bill</button>
          </div>
        </Card>
      </div>
      <Card title="Warranty register">
        <Table head={["Model", "Indoor / Outdoor", "Customer", "Invoice", "Start", "Warranty end", "Status", "Claims"]}>
          {warranties.map((w: any) => (
            <tr key={w.id}><Td className="max-w-[200px] truncate font-medium" title={w.serial?.product?.name}>{w.serial?.product?.name}</Td><Td className="font-mono text-xs">{w.serial?.indoorSerial} / {w.serial?.outdoorSerial}</Td><Td>{w.customerName}</Td><Td>{w.invoiceNumber}</Td><Td>{dmy(w.startDate)}</Td><Td>{dmy(w.endDate)}</Td><Td><Badge v={new Date(w.endDate) < new Date() && w.status === "active" ? "expired" : w.status} /></Td><Td>{w.claims?.map((c: any) => `${c.partDescription} x${c.quantity} (${c.claimStatus})`).join("; ") || "—"}</Td></tr>
          ))}
          {!warranties.length && <tr><Td>No warranties yet — they register automatically on delivery.</Td></tr>}
        </Table>
      </Card>
    </div>
  );
}

function ReturnsTab({ returns, sales, flash, fail, reload }: any) {
  const [saleId, setSaleId] = useState("");
  const [reason, setReason] = useState("");
  const [returnType, setReturnType] = useState("return");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [condition, setCondition] = useState<Record<string, string>>({});
  const sale = sales.find((s: any) => s.id === saleId);
  return (
    <div className="space-y-4">
      <Card title="Raise return / exchange against original invoice (Manager approves)">
        <div className="grid gap-3 md:grid-cols-3">
          <Field label="Original invoice"><SearchableSelect options={sales.map((s: any) => ({ value: s.id, label: `${s.saleNumber} — ${s.customerName} · ${money(s.totalAmount)}` }))} value={saleId} onChange={setSaleId} placeholder="Select invoice…" /></Field>
          <Field label="Type"><SearchableSelect options={["return", "exchange"]} value={returnType} onChange={setReturnType} /></Field>
          <Field label="Reason *"><input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        </div>
        {sale && <Table head={["Item", "Sold qty", "Return qty", "Condition on receipt"]}>
          {sale.items.map((i: any) => (
            <tr key={i.id}><Td>{i.description || i.product?.name}</Td><Td>{i.quantity}</Td>
              <Td><input type="number" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={qty[i.id] || 0} onChange={(e) => setQty({ ...qty, [i.id]: Number(e.target.value) })} /></Td>
              <Td><SearchableSelect options={["available", "damaged", "brand_claim"]} value={condition[i.id] || "available"} onChange={(v: string) => setCondition({ ...condition, [i.id]: v })} /></Td></tr>
          ))}
        </Table>}
        <button className={`${btnCls} mt-3`} onClick={async () => {
          try {
            const items = (sale?.items || []).filter((i: any) => (qty[i.id] || 0) > 0).map((i: any) => ({ saleItemId: i.id, quantity: qty[i.id], condition: condition[i.id] || "available" }));
            const d = await api("create_return", { saleId, reason, returnType, items });
            flash(`${returnType} ${d.return.returnNumber} raised ${money(d.return.totalRefund)} — Manager approval pending, refund by original method (${d.originalMethod})`);
            reload();
          } catch (e) { fail(e); }
        }}>Raise return for approval</button>
        <p className="mt-2 text-sm text-slate-600">Exchange: after the credit note, sell the replacement unit as a new invoice. Posted invoices are never edited.</p>
      </Card>
      <Card title="Returns & credit notes">
        <Table head={["Return", "Invoice", "Customer", "Refund", "Status", "Credit note", "FBR credit note", ""]}>
          {returns.map((r: any) => (
            <tr key={r.id}><Td className="font-semibold">{r.returnNumber}</Td><Td>{sales.find((s: any) => s.id === r.saleId)?.saleNumber || r.saleId}</Td><Td>{r.customerName}</Td><Td>{money(r.totalRefund)}</Td><Td><Badge v={r.status} /></Td><Td>{r.creditNoteNumber || "—"}</Td><Td>{r.fbrCreditNoteNumber || "—"}</Td>
              <Td className="flex gap-2">
                {r.status === "approved" && <button className={btnCls} onClick={async () => { try { const d = await api("receive_return", { returnId: r.id }); flash(`Received. Credit note ${d.return.creditNoteNumber}, refund ${money(d.payout)} by ${d.refundMethod}`); reload(); } catch (e) { fail(e); } }}>Warehouse receive + credit note</button>}
                {r.creditNoteNumber && <button className={btn2Cls} onClick={() => printDoc("Credit Note", `<h1>Workman Services — Sales Return / FBR Credit Note</h1><h2>${r.creditNoteNumber} · FBR ${r.fbrCreditNoteNumber || "—"} · Return ${r.returnNumber}</h2><p>Customer: ${r.customerName}<br/>Reason: ${r.reason}</p><table><tr><th>Item</th><th>Qty</th><th>Serials</th></tr>${r.items.map((i: any) => `<tr><td>${i.description}</td><td>${i.quantity}</td><td>${i.indoorSerial || ""} ${i.outdoorSerial || ""}</td></tr>`).join("")}</table><p><b>Refund ${money(r.totalRefund)}</b> (tax ${money(r.taxAmount)}) by original payment method.</p>`, r.id, r.creditNoteNumber)}>Print</button>}
              </Td></tr>
          ))}
          {!returns.length && <tr><Td>No returns yet.</Td></tr>}
        </Table>
      </Card>
    </div>
  );
}

function RecoveriesTab({ data, flash, fail, reload }: any) {
  const [pay, setPay] = useState<Record<string, any>>({});
  const [settlement, setSettlement] = useState<any>(null); // {gross, charges, reference}
  const [settlementBusy, setSettlementBusy] = useState(false);
  const [settlementError, setSettlementError] = useState("");
  const rows = data?.rows || [];
  return (
    <div className="space-y-4">
      <Card title="Receivables ageing by salesman (Accountants)">
        <Table head={["Salesman", "Current", "1–30 days", "31–60 days", "Over 60", "Total"]}>
          {(data?.bySalesman || []).map((r: any) => (
            <tr key={r.salesman}><Td className="font-semibold">{r.salesman}</Td><Td>{money(r.current)}</Td><Td>{money(r["1-30"])}</Td><Td>{money(r["31-60"])}</Td><Td className="font-semibold text-red-700">{money(r.over60)}</Td><Td className="font-bold">{money(r.total)}</Td></tr>
          ))}
          {!data?.bySalesman?.length && <tr><Td>No credit outstanding.</Td></tr>}
        </Table>
        <button className={`${btn2Cls} mt-3`} onClick={() => { setSettlementError(""); setSettlement({ gross: "", charges: "", reference: "" }); }}>Record card settlement</button>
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
                await api("card_settlement", { grossAmount: gross, charges, reference: String(settlement.reference).trim() });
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
        <Table head={["Cheque", "Bank", "Date", "Customer", "Kind", "Amount", ""]}>
          {(data?.pendingCheques || []).map((c: any) => (
            <tr key={c.id}><Td className="font-semibold">{c.reference || "—"}</Td><Td>{c.bankName || "—"}</Td><Td>{dmy(c.chequeDate)}</Td><Td>{c.customerName || "—"}</Td><Td>{c.kind}</Td><Td>{money(c.amount)}</Td>
              <Td className="flex gap-2">
                <button className={btnCls} onClick={async () => { try { await api("clear_cheque", { paymentId: c.id }); flash(`Cheque ${c.reference} cleared`); reload(); } catch (e) { fail(e); } }}>Cleared</button>
                <button className={btn2Cls} onClick={async () => { try { await api("bounce_cheque", { paymentId: c.id }); flash(`Cheque ${c.reference} bounced — amount put back on the customer balance`); reload(); } catch (e) { fail(e); } }}>Bounced</button>
              </Td></tr>
          ))}
          {!(data?.pendingCheques || []).length && <tr><Td>No cheques pending clearance.</Td></tr>}
        </Table>
      </Card>
      <Card title="Credit invoices — apply recovery payment">
        <Table head={["Invoice", "Customer", "Salesman", "Due", "Age", "Bucket", "Balance", "Recovery"]}>
          {rows.map((s: any) => {
            const p = pay[s.id] || { method: "cash", amount: s.balanceDue, reference: "", whtAmount: 0 };
            return (
              <tr key={s.id}><Td className="font-semibold">{s.saleNumber}</Td><Td>{s.customerName}</Td><Td>{s.salesmanName}</Td><Td>{dmy(s.dueDate)}</Td><Td>{s.ageDays}d</Td><Td><Badge v={s.bucket} /></Td><Td className="font-bold">{money(s.balanceDue)}</Td>
                <Td><div className="flex flex-wrap items-center gap-1">
                  <SearchableSelect options={["cash", "card", "bank", "cheque"]} value={p.method} onChange={(v: string) => setPay({ ...pay, [s.id]: { ...p, method: v } })} />
                  <input type="number" className="w-28 rounded-lg border border-slate-300 px-2 py-1" value={p.amount} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, amount: Number(e.target.value) } })} />
                  <input placeholder={p.method === "cheque" ? "Cheque no." : "Ref"} className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={p.reference} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, reference: e.target.value } })} />
                  {p.method === "cheque" && <><input placeholder="Bank" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={p.bankName || ""} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, bankName: e.target.value } })} /><DateField value={p.chequeDate || ""} onChange={(e: any) => setPay({ ...pay, [s.id]: { ...p, chequeDate: e.target.value } })} className="w-32 rounded-lg border border-slate-300 px-2 py-1" /></>}
                  <input type="number" placeholder="WHT" title="Tax deducted by customer" className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={p.whtAmount} onChange={(e) => setPay({ ...pay, [s.id]: { ...p, whtAmount: Number(e.target.value) } })} />
                  <button className={btnCls} onClick={async () => { try { await api("record_recovery", { saleId: s.id, ...p }); flash(`Recovery applied to ${s.saleNumber}`); reload(); } catch (e) { fail(e); } }}>Receive</button>
                </div></Td></tr>
            );
          })}
          {!rows.length && <tr><Td>No credit balances.</Td></tr>}
        </Table>
      </Card>
    </div>
  );
}

function RegisterTab({ session, locations, flash, fail, reload }: any) {
  const [float, setFloat] = useState(0);
  const [branch, setBranch] = useState(locations[1] || locations[0] || "Counter");
  const [denoms, setDenoms] = useState<Record<string, number>>({});
  const [varianceReason, setVarianceReason] = useState("");
  const [drop, setDrop] = useState<any>({ dropType: "cash_out", amount: 0, reason: "" });
  const [zReport, setZReport] = useState<any>(null);
  const [depositTarget, setDepositTarget] = useState<any>(null);
  const [depositRef, setDepositRef] = useState("");
  const [depositBusy, setDepositBusy] = useState(false);
  const [depositError, setDepositError] = useState("");
  const [past, setPast] = useState<any[]>([]);
  useEffect(() => { api("reports").then((d) => setPast(d.sessions || [])).catch(() => null); }, [session?.id, zReport]);
  const counted = Object.entries(denoms).reduce((s, [d, c]) => s + Number(d) * (Number(c) || 0), 0);
  const expected = session ? r2(session.openingFloat + session.cashSalesAmount + session.cashInTotal - session.cashOutTotal - (session.refundsTotal || 0)) : 0;
  return (
    <div className="space-y-4">
      {!session ? (
        <Card title="Open shift (Cashier)">
          <div className="grid gap-3 md:grid-cols-3">
            <Field label="Cash float counted"><input type="number" className={inputCls} value={float} onChange={(e) => setFloat(Number(e.target.value))} /></Field>
            <Field label="Register / branch"><SearchableSelect options={locations} value={branch} onChange={setBranch} /></Field>
          </div>
          <button className={`${btnCls} mt-3`} onClick={async () => { try { const d = await api("open_register", { openingFloat: float, branch }); flash(`Shift ${d.session.sessionNumber} open with float ${money(float)}`); reload(); } catch (e) { fail(e); } }}>Open shift</button>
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
            <Field label="Amount"><input type="number" className={inputCls} value={drop.amount} onChange={(e) => setDrop({ ...drop, amount: Number(e.target.value) })} /></Field>
            <Field label="Reason"><input className={inputCls} value={drop.reason} onChange={(e) => setDrop({ ...drop, reason: e.target.value })} /></Field>
            <div className="flex items-end"><button className={btn2Cls} onClick={async () => { try { await api("cash_drop", drop); flash("Drawer movement recorded"); reload(); } catch (e) { fail(e); } }}>Record</button></div>
          </div>
          <h3 className="mt-5 font-bold">Z close — count cash by denomination</h3>
          <div className="mt-2 grid grid-cols-3 gap-2 md:grid-cols-6">
            {[5000, 1000, 500, 100, 50, 20, 10].map((d) => (
              <Field key={d} label={`Rs ${d} notes`}><input type="number" className={inputCls} value={denoms[String(d)] || 0} onChange={(e) => setDenoms({ ...denoms, [String(d)]: Number(e.target.value) })} /></Field>
            ))}
          </div>
          <div className="mt-2 text-sm">Counted <b>{money(counted)}</b> · Expected <b>{money(expected)}</b> · Variance <b className={counted - expected === 0 ? "text-emerald-700" : "text-red-700"}>{money(counted - expected)}</b></div>
          <Field label="Variance reason (Manager approval if any difference)"><input className={inputCls} value={varianceReason} onChange={(e) => setVarianceReason(e.target.value)} /></Field>
          <button className={`${btnCls} mt-3`} onClick={async () => {
            try { const d = await api("close_register", { denominations: denoms, varianceReason }); setZReport(d.zReport); flash(`Z close done. Variance ${money(d.zReport.discrepancy)} (${d.zReport.varianceStatus}). Deposit cash to bank next morning.`); reload(); }
            catch (e) { fail(e); }
          }}>Run Z close</button>
        </Card>
      )}
      <Card title="Past Z reports & bank deposit">
        <Table head={["Session", "Cashier", "Opened", "Closed", "Expected", "Counted", "Variance", "Variance status", "Deposit", ""]}>
          {past.map((s: any) => (
            <tr key={s.id}><Td className="font-semibold">{s.sessionNumber}</Td><Td>{s.cashierName}</Td><Td>{dmy(s.openedAt)}</Td><Td>{dmy(s.closedAt)}</Td><Td>{money(s.expectedCash)}</Td><Td>{money(s.closingCash)}</Td><Td>{money(s.discrepancy)}</Td><Td><Badge v={s.varianceStatus} /></Td><Td><Badge v={s.depositStatus} /> {s.depositAmount ? money(s.depositAmount) : ""}</Td>
              <Td className="flex gap-2">
                <button className={btn2Cls} onClick={() => printDoc("Z Report", `<h1>Z Report ${s.sessionNumber}</h1><p>Cashier ${s.cashierName} · ${dmy(s.openedAt)} – ${dmy(s.closedAt)}</p><table><tr><td>Float</td><td class="r">${money(s.openingFloat)}</td></tr><tr><td>Cash sales</td><td class="r">${money(s.cashSalesAmount)}</td></tr><tr><td>Card / Bank / Cheque / Credit</td><td class="r">${money(s.cardTotal)} / ${money(s.bankTotal)} / ${money(s.chequeTotal)} / ${money(s.creditTotal)}</td></tr><tr><td>Expected cash</td><td class="r">${money(s.expectedCash)}</td></tr><tr><td>Counted</td><td class="r">${money(s.closingCash)}</td></tr><tr class="tot"><td>Variance (${s.varianceStatus})</td><td class="r">${money(s.discrepancy)}</td></tr></table>`, s.id, s.sessionNumber)}>Print Z</button>
                {s.status === "closed" && s.depositStatus !== "deposited" && <button className={btnCls} onClick={() => { setDepositError(""); setDepositRef(""); setDepositTarget(s); }}>Deposit to bank</button>}
              </Td></tr>
          ))}
          {!past.length && <tr><Td>No register sessions yet.</Td></tr>}
        </Table>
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
              await api("deposit_cash", { sessionId: depositTarget.id, amount: depositTarget.closingCash, reference: depositRef.trim() });
              flash(`Deposited ${money(depositTarget.closingCash)} against ${depositTarget.sessionNumber}`);
              setDepositTarget(null);
              reload();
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

function ApprovalsTab({ approvals, flash, fail, reload }: any) {
  const [note, setNote] = useState("");
  return (
    <Card title="Manager approvals — discounts, below-minimum, credit, returns, cash variance">
      <Field label="Decision note"><input className={`${inputCls} max-w-lg`} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <Table head={["Type", "Reference", "Requested by", "Amount / %", "Reason", "Status", "Decided by", ""]}>
        {approvals.map((a: any) => (
          <tr key={a.id}><Td><Badge v={a.type} /></Td><Td className="font-mono text-xs">{a.refNumber || a.refId}<div className="text-slate-400">{a.id}</div></Td><Td>{a.requestedBy}</Td><Td>{money(a.amount)}{a.percent ? ` · ${a.percent}%` : ""}</Td><Td>{a.reason}</Td><Td><Badge v={a.status} /></Td><Td>{a.decidedBy || "—"}</Td>
            <Td>{a.status === "pending" && <div className="flex gap-2">
              <button className={btnCls} onClick={async () => { try { await api("decide_approval", { approvalId: a.id, approve: true, note }); flash("Approved"); reload(); } catch (e) { fail(e); } }}>Approve</button>
              <button className={btn2Cls} onClick={async () => { try { await api("decide_approval", { approvalId: a.id, approve: false, note }); flash("Rejected"); reload(); } catch (e) { fail(e); } }}>Reject</button>
            </div>}</Td></tr>
        ))}
        {!approvals.length && <tr><Td>No approval requests.</Td></tr>}
      </Table>
    </Card>
  );
}

function PriceTab({ products, customers, flash, fail, reload }: any) {
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [creditQ, setCreditQ] = useState("");
  const [creditPage, setCreditPage] = useState(0);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [credit, setCredit] = useState<Record<string, any>>({});
  const filtered = products.filter((p: any) => !q || `${p.name} ${p.sku} ${p.category || ""}`.toLowerCase().includes(q.toLowerCase()));
  const zeroPriced = products.filter((p: any) => !(p.unitPrice > 0)).length;
  return (
    <div className="space-y-4">
      <Card title="Price list — sale / minimum / cost (Head of Accounts)">
        <p className="mb-2 text-sm text-slate-600">{zeroPriced} item(s) at PKR 0 are unsellable until priced here. Below minimum price needs Manager approval. Price list and opening stock are client data — not invented.</p>
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search item / SKU / category…" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />
        <Table head={["Item", "Category", "Stock avail", "Sale price", "Minimum", "Cost", "Serial unit?", "Warranty months", ""]}>
          {filtered.slice(page * 25, page * 25 + 25).map((p: any) => {
            const e = edits[p.id] || {};
            const val = (k: string) => (e[k] !== undefined ? e[k] : p[k]);
            return (
              <tr key={p.id}><Td className="min-w-[220px]"><div className="font-medium">{p.name}</div><div className="text-xs text-slate-500">{p.sku} · {p.unit}</div></Td>
                <Td className="min-w-[11rem]"><input className="w-44 shrink-0 rounded-lg border border-slate-300 px-2 py-1" value={val("category") || ""} placeholder="Category" title={val("category") || "Category, e.g. HVAC Units"} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, category: ev.target.value } })} /></Td>
                <Td>{p.availableQty} <span className="text-xs text-slate-500">(stock {p.stockQuantity}, reserved {p.reservedQty})</span></Td>
                {["unitPrice", "minPrice", "costPrice"].map((k) => (
                  <Td key={k}><input type="number" className={`w-32 rounded-lg border px-2 py-1 ${k === "unitPrice" && !(val(k) > 0) ? "border-red-400 bg-red-50" : "border-slate-300"}`} value={val(k)} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, [k]: Number(ev.target.value) } })} /></Td>
                ))}
                <Td><input type="checkbox" checked={!!val("isSerialized")} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, isSerialized: ev.target.checked } })} /></Td>
                <Td><input type="number" className="w-20 rounded-lg border border-slate-300 px-2 py-1" value={val("warrantyMonths")} onChange={(ev) => setEdits({ ...edits, [p.id]: { ...e, warrantyMonths: Number(ev.target.value) } })} /></Td>
                <Td><button className={btn2Cls} onClick={async () => { try { await api("update_price", { productId: p.id, ...e }); flash(`Price updated: ${p.name}`); reload(); } catch (err) { fail(err); } }}>Save</button></Td></tr>
            );
          })}
        </Table>
        <Pager page={page} setPage={setPage} total={filtered.length} pageSize={25} />
      </Card>
      <Card title="Customer credit limits (Head of Accounts)">
        <input className={`${inputCls} mb-3 max-w-md`} placeholder="Search customer / phone…" value={creditQ} onChange={(e) => { setCreditQ(e.target.value); setCreditPage(0); }} />
        <Table head={["Customer", "Phone", "Credit approved", "Credit limit", "Terms days", "Tax-inclusive", ""]}>
          {(customers || []).filter((c: any) => !creditQ || `${c.name} ${c.phone}`.toLowerCase().includes(creditQ.toLowerCase())).slice(creditPage * 25, creditPage * 25 + 25).map((c: any) => {
            const e = credit[c.id] || {};
            const val = (k: string) => (e[k] !== undefined ? e[k] : c[k]);
            return (
              <tr key={c.id}><Td className="font-medium">{c.name}</Td><Td>{c.phone}</Td>
                <Td><input type="checkbox" checked={!!val("creditApproved")} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditApproved: ev.target.checked } })} /></Td>
                <Td><input type="number" className="w-32 rounded-lg border border-slate-300 px-2 py-1" value={val("creditLimit")} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditLimit: Number(ev.target.value) } })} /></Td>
                <Td><input type="number" className="w-24 rounded-lg border border-slate-300 px-2 py-1" value={val("creditTermsDays")} onChange={(ev) => setCredit({ ...credit, [c.id]: { ...e, creditTermsDays: Number(ev.target.value) } })} /></Td>
                <Td>{c.taxInclusive ? "Yes" : "No"}</Td>
                <Td><button className={btn2Cls} onClick={async () => { try { await api("upsert_customer", { id: c.id, name: c.name, phone: c.phone, addressText: c.addressText, cnic: c.cnic, ntnNumber: c.ntnNumber, taxInclusive: c.taxInclusive, creditApproved: !!val("creditApproved"), creditLimit: Number(val("creditLimit")) || 0, creditTermsDays: Number(val("creditTermsDays")) || 0 }); flash(`Credit set for ${c.name}`); reload(); } catch (err) { fail(err); } }}>Save</button></Td></tr>
            );
          })}
        </Table>
        <Pager page={creditPage} setPage={setCreditPage} total={(customers || []).filter((c: any) => !creditQ || `${c.name} ${c.phone}`.toLowerCase().includes(creditQ.toLowerCase())).length} pageSize={25} />
      </Card>
    </div>
  );
}

function ReportsTab({ data, fail, reload }: any) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [local, setLocal] = useState<any>(null);
  const d = local || data;
  const section = (title: string, rows: any[], cols: Array<[string, (r: any) => any]>) => (
    <Card title={title}>
      <Table head={cols.map((c) => c[0])}>
        {(rows || []).slice(0, 60).map((r: any, i: number) => <tr key={i}>{cols.map(([h, f]) => <Td key={h}>{f(r)}</Td>)}</tr>)}
        {!(rows || []).length && <tr><Td>No data in range.</Td></tr>}
      </Table>
    </Card>
  );
  return (
    <div className="space-y-4">
      <Card title="POS reports">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="From (DD/MM/YYYY)"><DateField value={from} onChange={(e: any) => setFrom(e.target.value)} className={inputCls} /></Field>
          <Field label="To (DD/MM/YYYY)"><DateField value={to} onChange={(e: any) => setTo(e.target.value)} className={inputCls} /></Field>
          <button className={btnCls} onClick={async () => { try { setLocal(await api(`reports&from=${from}&to=${to}`)); } catch (e) { fail(e); } }}>Run report</button>
          <button className={btn2Cls} onClick={() => { setLocal(null); reload(); }}>Last 30 days</button>
        </div>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {section("Daily sales by branch", d?.dailyByBranch, [["Day · Branch", (r) => r.name], ["Sales", (r) => money(r.total)]])}
        {section("Sales by salesman", d?.bySalesman, [["Salesman", (r) => r.name], ["Sales", (r) => money(r.total)]])}
        {section("Receipts by payment method", d?.byPaymentMethod, [["Method", (r) => r.name], ["Amount", (r) => money(r.total)]])}
        {section("Units sold by model", d?.unitsByModel, [["Model / item", (r) => r.name], ["Qty", (r) => r.total]])}
        {section("Discounts given", d?.discounts, [["Invoice", (r) => r.saleNumber], ["Customer", (r) => r.customer], ["Salesman", (r) => r.salesman], ["Discount", (r) => money(r.discount)]])}
        {section("Cash variance (Z)", d?.variance, [["Session", (r) => r.session], ["Cashier", (r) => r.cashier], ["Expected", (r) => money(r.expected)], ["Counted", (r) => money(r.counted)], ["Variance", (r) => money(r.discrepancy)], ["Status", (r) => <Badge v={r.status} />]])}
        {section("Bookings & reserved stock", d?.bookings, [["Booking", (r) => r.bookingNumber], ["Customer", (r) => r.customerName], ["Advance", (r) => money(r.advancePaid)], ["Reserved items", (r) => r.items.map((i: any) => `${i.description} x${i.reservedQty - i.soldQty}`).join("; ")]])}
        {section("Returns", d?.returns, [["Return", (r) => r.returnNumber], ["Customer", (r) => r.customerName], ["Refund", (r) => money(r.totalRefund)], ["Status", (r) => <Badge v={r.status} />], ["Credit note", (r) => r.creditNoteNumber || "—"]])} 
        {section("Installation pending", d?.installPending, [["Invoice", (r) => r.saleNumber], ["Customer", (r) => r.customerName], ["Delivery", (r) => <Badge v={r.deliveryStatus} />]])}
        {section("Units & serials", d?.serials, [["Model", (r) => r.product?.name], ["Indoor / Outdoor", (r) => `${r.indoorSerial} / ${r.outdoorSerial}`], ["Status", (r) => <Badge v={r.status} />], ["Location", (r) => r.location]])}
        {section("Warranty register", d?.warranties, [["Model", (r) => r.serial?.product?.name], ["Customer", (r) => r.customerName], ["Invoice", (r) => r.invoiceNumber], ["Ends", (r) => dmy(r.endDate)], ["Status", (r) => <Badge v={r.status} />]])}
        {section("X/Z sessions", d?.sessions, [["Session", (r) => r.sessionNumber], ["Cashier", (r) => r.cashierName], ["Sales", (r) => money(r.totalSalesAmount)], ["Status", (r) => <Badge v={r.status} />], ["Deposit", (r) => <Badge v={r.depositStatus} />]])}
      </div>
    </div>
  );
}

function SettingsTab({ settings, flash, fail, reload }: any) {
  const [form, setForm] = useState<any>(null);
  useEffect(() => { if (settings && Object.keys(settings).length) setForm({ ...settings, locations: (settings.locations || []).join(", ") }); }, [JSON.stringify(settings)]); // eslint-disable-line
  if (!form) return <Card title="POS settings">Loading…</Card>;
  const num = (k: string, label: string) => (
    <Field label={label}><input type="number" className={inputCls} value={form[k]} onChange={(e) => setForm({ ...form, [k]: Number(e.target.value) })} /></Field>
  );
  return (
    <Card title="POS policy settings (Head of Accounts / Manager) — setters, never hardcoded">
      <div className="grid gap-3 md:grid-cols-3">
        {num("salesmanDiscountLimitPercent", "Salesman discount limit %")}
        {num("managerDiscountLimitPercent", "Manager discount limit %")}
        {num("defaultCreditTermsDays", "Default credit terms (days)")}
        {num("defaultWarrantyMonths", "Default warranty (months)")}
        {num("goodsTaxRatePercent", "Goods sales tax % (FBR)")}
        {num("installationTaxRatePercent", "Installation services tax % (PRA)")}
        {num("varianceApprovalThreshold", "Cash variance approval threshold (PKR)")}
        {num("overdueBlockDays", "Overdue credit block after (days past due)")}
        <Field label="FBR mode">
          <SearchableSelect options={[
            { value: "local", label: "Local sequential number (until FBR credentials)" },
            { value: "manual", label: "Manual FBR number entry" },
            { value: "integration", label: "FBR integration (needs client credentials)" },
          ]} value={form.fbrMode} onChange={(v: string) => setForm({ ...form, fbrMode: v })} />
        </Field>
        <Field label="FBR number prefix"><input className={inputCls} value={form.fbrPrefix} onChange={(e) => setForm({ ...form, fbrPrefix: e.target.value })} /></Field>
        <Field label="Stock locations / branches (comma separated)"><input className={inputCls} value={form.locations} onChange={(e) => setForm({ ...form, locations: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.taxInclusiveDefault} onChange={(e) => setForm({ ...form, taxInclusiveDefault: e.target.checked })} /> Tax-inclusive by default</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.requireOpenRegister} onChange={(e) => setForm({ ...form, requireOpenRegister: e.target.checked })} /> No sale on closed register</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.blockOverdueCredit} onChange={(e) => setForm({ ...form, blockOverdueCredit: e.target.checked })} /> Block overdue credit customers</label>
      </div>
      <p className="mt-3 text-sm text-amber-800">Branch is a location label on current production. When multi-branch merges, these locations align to branch entities and Cash in Hand – Counter becomes one account per branch. FBR/PRA live submission needs client credentials — documents, number field and print work now.</p>
      <button className={`${btnCls} mt-3`} onClick={async () => {
        try {
          await api("save_settings", { settings: { ...form, locations: String(form.locations).split(",").map((x: string) => x.trim()).filter(Boolean) } });
          flash("POS settings saved"); reload();
        } catch (e) { fail(e); }
      }}>Save settings</button>
    </Card>
  );
}
