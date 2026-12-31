"use client";

import React, { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import { Count, IconChip, Initials, Kpi, look, Ring, seg, segGroup, Split, Status, tab, tabRow } from "@/components/ui/Look";
import AddCustomerDrawer from "@/components/drawers/AddCustomerDrawer";
import { formatCurrency, formatDateTime, formatJobType, cn } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import toast from "@/lib/toast";
import { notify } from "@/lib/notify";
import { Search, Plus, Phone, MapPin, Mail, MessageSquare, ChevronRight, CreditCard, X, RefreshCw, User, Building2, Landmark } from "lucide-react";

/**
 * Supplier 360 panel (2026-12-24): suppliers inside Customer 360.
 * Read-only view over Vendor + PurchaseOrder + SupplierInvoice +
 * SupplierPayment + VendorLedgerEntry via /api/customers/suppliers.
 * The API enforces the Procurement Vendors-tab gate and cost masking;
 * this panel only renders for holders of those permissions, and vendor
 * editing stays in Procurement -> Vendors.
 */
function Supplier360Panel() {
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [selectedSupplierId, setSelectedSupplierId] = useState<string | null>(null);
  const [supplier360, setSupplier360] = useState<any | null>(null);
  const [loading360, setLoading360] = useState(false);
  const [activeTab, setActiveTab] = useState<"pos" | "invoices" | "payments" | "ledger">("pos");

  const moneyText = (value: number | null | undefined) =>
    value === null || value === undefined ? "—" : formatCurrency(value);

  const fetchSuppliers = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError("");
      const res = await fetch(
        `/api/customers/suppliers?search=${encodeURIComponent(searchQuery)}`
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setSuppliers([]);
        setLoadError(data?.error || "Could not load suppliers.");
        return;
      }
      const list = Array.isArray(data?.suppliers) ? data.suppliers : [];
      setSuppliers(list);
      if (!selectedSupplierId && list.length > 0) {
        setSelectedSupplierId(list[0].id);
      }
    } catch (err) {
      console.error("Failed to load suppliers:", err);
      setLoadError("Could not load suppliers.");
    } finally {
      setLoading(false);
    }
  }, [searchQuery, selectedSupplierId]);

  useEffect(() => {
    fetchSuppliers();
  }, [fetchSuppliers]);

  const fetchSupplier360 = useCallback(async (supplierId: string) => {
    try {
      setLoading360(true);
      const res = await fetch(`/api/customers/suppliers/${supplierId}`);
      if (res.ok) {
        setSupplier360(await res.json());
      } else {
        setSupplier360(null);
      }
    } catch (err) {
      console.error("Failed loading Supplier 360:", err);
      setSupplier360(null);
    } finally {
      setLoading360(false);
    }
  }, []);

  useEffect(() => {
    if (selectedSupplierId) {
      fetchSupplier360(selectedSupplierId);
    }
  }, [selectedSupplierId, fetchSupplier360]);

  const totalPayable = suppliers.reduce(
    (sum, s) => sum + (typeof s.ledgerBalance === "number" ? s.ledgerBalance : 0),
    0
  );
  const costsMasked = supplier360?.costsMasked === true;

  const tabButton = (t: "pos" | "invoices" | "payments" | "ledger", label: string, count: number) => (
    <button type="button" onClick={() => setActiveTab(t)} aria-current={activeTab === t ? "page" : undefined} className={tab(activeTab === t)}>
      {label} <Count>{count}</Count>
    </button>
  );

  const emptyState = (text: string) => (
    <div className="p-8 text-center text-sm text-[#63636B]">
      {text}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label="Suppliers" value={suppliers.length} note="Vendor records" />
        <Kpi label="Purchase orders" value={suppliers.reduce((sum, s) => sum + (s._count?.purchaseOrders || 0), 0)} note="All listed suppliers" />
        <Kpi label="Total payable" value={suppliers.some((s) => typeof s.ledgerBalance === "number") ? formatCurrency(totalPayable) : "\u2014"} tone={totalPayable > 0 ? "amber" : undefined} note={totalPayable > 0 ? "Owed to suppliers" : "Settled or in advance"} />
        <Kpi
          label="We owe this supplier"
          value={moneyText(supplier360?.stats?.ledgerBalance)}
          tone={(supplier360?.stats?.ledgerBalance || 0) > 0 ? "amber" : undefined}
          visual={supplier360?.stats?.totalInvoiced > 0 ? <Ring size={44} label="Paid to this supplier" value={((supplier360.stats.totalPaid || 0) / supplier360.stats.totalInvoiced) * 100} /> : undefined}
          note={(supplier360?.stats?.ledgerBalance || 0) > 0 ? "Payable due" : "Settled or in advance"}
        />
      </div>

      {/* Main Split Layout: Supplier Directory (Left) + Supplier 360 Hub (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-[290px_minmax(0,1fr)] items-start gap-4">
        <section className={`${look.panel} flex max-h-[420px] flex-col overflow-hidden lg:h-[760px] lg:max-h-none`}>
          <div className="space-y-2.5 p-4">
            <div className="flex items-center justify-between">
              <h2 className={look.title}>Suppliers ({suppliers.length})</h2>
              <button type="button" onClick={fetchSuppliers} className="grid h-8 w-8 place-items-center rounded-lg text-[#52525B] hover:bg-[#F1F2F5]" title="Refresh list" aria-label="Refresh list"><RefreshCw className="h-4 w-4" /></button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
              <input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Name, contact, category" aria-label="Search" className={`${look.input} !h-9 !pl-9`} />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto border-t border-[#F0F1F4]">
            {loading ? (
              <div className="p-8 text-center text-xs text-[#71717A]">Loading suppliers...</div>
            ) : loadError ? (
              <div className="p-8 text-center text-xs text-rose-700">{loadError}</div>
            ) : suppliers.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#71717A]">
                {searchQuery ? (
                  <>No suppliers found matching &quot;{searchQuery}&quot;.</>
                ) : (
                  <>
                    No suppliers yet — add vendors in{" "}
                    <Link href="/procurement?tab=vendors" className="font-bold text-[#0D7A5F] hover:underline">
                      Procurement → Vendors
                    </Link>
                    .
                  </>
                )}
              </div>
            ) : (
              suppliers.map((s) => {
                const isSelected = selectedSupplierId === s.id;
                return (
                  <button key={s.id} type="button" aria-current={isSelected || undefined} onClick={() => setSelectedSupplierId(s.id)} className={cn("flex w-full items-center gap-3 border-b border-l-[3px] border-b-[#F0F1F4] px-4 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F]", isSelected ? "border-l-[#0D7A5F] bg-[#EFF8F5]" : "border-l-transparent hover:bg-[#FAFBFB]")}>
                    <Initials name={s.name} size={34} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-[#18181B]" title={s.name}>{s.name}</span>
                      <span className="block truncate text-[13px] tabular-nums text-[#63636B]">{s.category}{s.vendorCode ? `, ${s.vendorCode}` : ""}</span>
                      <span className="block truncate text-[13px] text-[#63636B]">{s.contactPerson || s.phone || s.email || s.addressText || "\u2014"}</span>
                    </span>
                    <span className="shrink-0 text-right">
                      <Count>{s._count?.purchaseOrders || 0} POs</Count>
                      {typeof s.ledgerBalance === "number" && s.ledgerBalance !== 0 && <span className={cn("mt-1 block text-xs font-medium tabular-nums", s.ledgerBalance > 0 ? "text-[#8A5200]" : "text-[#0A624C]")}>{formatCurrency(s.ledgerBalance)}</span>}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        <div className="min-w-0 bg-white rounded-[14px] border border-[#E9EAEE] overflow-hidden flex flex-col lg:min-h-[760px]">
          {loading360 ? (
            <div className="p-16 text-center text-[13px] text-[#63636B] m-auto">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[#0D7A5F]" />
              Loading complete Supplier 360 profile...
            </div>
          ) : !supplier360 ? (
            <div className="p-16 text-center text-[13px] text-[#63636B] m-auto">
              Select a supplier on the left to inspect purchase orders, invoices, payments and
              ledger history.
            </div>
          ) : (
            <div className="flex flex-col h-full">
              <div className="p-5 border-b border-[#E9EAEE] ">
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                  <div className="flex items-start gap-3.5">
                    <Initials name={supplier360.name} size={44} />
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-base font-semibold text-[#18181B] tracking-tight">
                          {supplier360.name}
                        </h2>
                        <span className="text-[13px] text-[#63636B]">
                          {supplier360.vendorCode || `ID: ${supplier360.id.slice(0, 8)}`}
                        </span>
                        <span
                          className={cn(
                            "text-[13px] tabular-nums px-2 py-0.5 rounded-full font-medium border",
                            supplier360.status === "Active"
                              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                              : "bg-rose-50 text-rose-700 border-rose-200"
                          )}
                        >
                          {supplier360.status}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-[#63636B]">
                        {supplier360.contactPerson && (
                          <span className="font-semibold text-[#18181B]">{supplier360.contactPerson}</span>
                        )}
                        {supplier360.phone && (
                          <a
                            href={`tel:${supplier360.phone}`}
                            className="tabular-nums font-semibold text-[#18181B] hover:text-[#0D7A5F] flex items-center gap-1"
                          >
                            <Phone className="w-3.5 h-3.5 text-[#0D7A5F]" />
                            {supplier360.phone}
                          </a>
                        )}
                        {supplier360.email && (
                          <a
                            href={`mailto:${supplier360.email}`}
                            className="text-[#63636B] hover:text-[#18181B] flex items-center gap-1"
                          >
                            <Mail className="w-3.5 h-3.5 text-[#63636B]" />
                            {supplier360.email}
                          </a>
                        )}
                        {supplier360.addressText && (
                          <span className="flex items-center gap-1">
                            <MapPin className="w-3.5 h-3.5 text-rose-500" />
                            {supplier360.addressText}
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-[#63636B]">
                        <span>Category: {supplier360.category}</span>
                        <span>
                          Terms: {supplier360.paymentTerms || "Net 30"}
                          {supplier360.paymentTermsDays ? ` (${supplier360.paymentTermsDays} days)` : ""}
                        </span>
                        {supplier360.ntnNumber && <span>NTN: {supplier360.ntnNumber}</span>}
                        {supplier360.strnNumber && <span>STRN: {supplier360.strnNumber}</span>}
                        {supplier360.bankName && (
                          <span className="flex items-center gap-1">
                            <Landmark className="w-3 h-3 text-[#63636B]" />
                            {supplier360.bankName}
                            {supplier360.bankAccountNumber ? ` · ${supplier360.bankAccountNumber}` : ""}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Link
                      href="/procurement?tab=vendors"
                      className="px-3 py-1.5 rounded-[10px] bg-white hover:bg-[#FBFBFC] border border-[#E9EAEE] text-[13px] font-semibold text-zinc-800 flex items-center gap-1 transition"
                    >
                      <Building2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      <span>Manage in Procurement</span>
                    </Link>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-3 bg-white rounded-[10px] border border-[#E9EAEE]">
                    <span className="text-[13px] font-medium text-[#63636B] block">
                      Open POs
                    </span>
                    <p className="text-lg font-semibold text-[#18181B] tabular-nums">
                      {supplier360.stats?.openPurchaseOrders || 0}
                      <span className="text-[13px] text-[#63636B] font-semibold">
                        {" "}
                        / {supplier360.stats?.totalPurchaseOrders || 0} total
                      </span>
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-[10px] border border-[#E9EAEE]">
                    <span className="text-[13px] font-medium text-[#63636B] block">
                      Total Invoiced
                    </span>
                    <p className="text-lg font-semibold text-[#18181B] tabular-nums">
                      {moneyText(supplier360.stats?.totalInvoiced)}
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-[10px] border border-[#E9EAEE]">
                    <span className="text-[13px] font-medium text-[#63636B] block">
                      Outstanding Invoices
                    </span>
                    <p className="text-lg font-semibold text-[#8A5200] tabular-nums">
                      {moneyText(supplier360.stats?.outstandingInvoices)}
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-[10px] border border-[#E9EAEE]">
                    <span className="text-[13px] font-medium text-[#63636B] block">
                      WHT Withheld
                    </span>
                    <p className="text-lg font-semibold text-[#18181B] tabular-nums">
                      {moneyText(supplier360.stats?.whtWithheld)}
                    </p>
                  </div>
                </div>
                {costsMasked && (
                  <p className="mt-3 text-[13px] text-[#63636B]">
                    Amounts are hidden — viewing supplier costs needs the
                    procurement.costs.view permission.
                  </p>
                )}
              </div>

              <div className="px-5 border-b border-[#E9EAEE] bg-white flex items-center gap-6 overflow-x-auto text-[13px] font-medium">
                {tabButton("pos", "Purchase Orders", supplier360.stats?.totalPurchaseOrders || 0)}
                {tabButton("invoices", "Invoices", supplier360.stats?.totalInvoices || 0)}
                {tabButton("payments", "Payments", supplier360.stats?.totalPayments || 0)}
                {tabButton("ledger", "Ledger", supplier360.vendorLedgerEntries?.length || 0)}
              </div>

              <div className="flex-1 overflow-y-auto p-5 [&>div>.-mx-5:first-child]:-mt-5 [&>.-mx-5:first-child]:-mt-5">
                {activeTab === "pos" &&
                  (supplier360.purchaseOrders?.length === 0 ? (
                    emptyState("No purchase orders raised for this supplier yet.")
                  ) : (
                    <div className="-mx-5 overflow-x-auto">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr>
                            <th className={look.th}>PO Number</th>
                            <th className={look.th}>Date</th>
                            <th className={look.th}>Expected Delivery</th>
                            <th className={look.th}>Status</th>
                            <th className={`${look.th} text-right`}>Total</th>
                            <th className={`${look.th} text-right`}>Net Payable</th>
                          </tr>
                        </thead>
                        <tbody>
                          {supplier360.purchaseOrders.map((po: any) => (
                            <tr key={po.id} className={look.row}>
                              <td className={`${look.td} font-medium text-[#0D7A5F]`}>
                                <Link href="/procurement?tab=pos" className="hover:underline">
                                  {po.poNumber}
                                </Link>
                              </td>
                              <td className={look.td}>
                                {formatDateTime(po.poDate)}
                              </td>
                              <td className={look.td}>
                                {po.expectedDeliveryDate ? formatDateTime(po.expectedDeliveryDate) : "—"}
                              </td>
                              <td className={look.td}>
                                <Status status={po.status} />
                              </td>
                              <td className={`${look.td} text-right font-medium`}>
                                {moneyText(po.totalAmount)}
                              </td>
                              <td className={`${look.td} text-right font-medium`}>
                                {moneyText(po.netPayable)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}

                {activeTab === "invoices" &&
                  (supplier360.supplierInvoices?.length === 0 ? (
                    emptyState("No supplier invoices recorded for this supplier yet.")
                  ) : (
                    <div className="-mx-5 overflow-x-auto">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr>
                            <th className={look.th}>Invoice</th>
                            <th className={look.th}>Date / Due</th>
                            <th className={look.th}>PO</th>
                            <th className={look.th}>Match / Payment</th>
                            <th className={`${look.th} text-right`}>Total</th>
                            <th className={`${look.th} text-right`}>Paid</th>
                            <th className={`${look.th} text-right`}>Outstanding</th>
                          </tr>
                        </thead>
                        <tbody>
                          {supplier360.supplierInvoices.map((inv: any) => (
                            <tr key={inv.id} className={look.row}>
                              <td className={`${look.td} font-medium`}>
                                {inv.invoiceNumber}
                                <span className="block text-[13px] text-[#63636B] font-normal">
                                  {inv.referenceNumber}
                                </span>
                              </td>
                              <td className={look.td}>
                                {formatDateTime(inv.invoiceDate)}
                                {inv.dueDate && (
                                  <span className="block">Due {formatDateTime(inv.dueDate)}</span>
                                )}
                              </td>
                              <td className={look.td}>
                                {inv.po?.poNumber || "Direct bill"}
                              </td>
                              <td className={look.td}>
                                <Status status={inv.matchStatus} />
                                <span className="block text-[13px] text-[#63636B] mt-1 capitalize">
                                  {String(inv.paymentStatus || "").replace(/_/g, " ")}
                                </span>
                              </td>
                              <td className={`${look.td} text-right font-medium`}>
                                {moneyText(inv.totalAmount)}
                              </td>
                              <td className={`${look.td} text-right font-semibold text-emerald-700`}>
                                {moneyText(inv.paidAmount)}
                              </td>
                              <td className={`${look.td} text-right font-medium text-[#8A5200]`}>
                                {moneyText(inv.outstanding)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}

                {activeTab === "payments" &&
                  (supplier360.supplierPayments?.length === 0 ? (
                    emptyState("No payments recorded for this supplier yet.")
                  ) : (
                    <div className="-mx-5 overflow-x-auto">
                      <table className="w-full border-collapse text-left text-sm">
                        <thead>
                          <tr>
                            <th className={look.th}>Payment</th>
                            <th className={look.th}>Date</th>
                            <th className={look.th}>Against Invoice</th>
                            <th className={look.th}>Method / Reference</th>
                            <th className={`${look.th} text-right`}>WHT</th>
                            <th className={`${look.th} text-right`}>Amount</th>
                          </tr>
                        </thead>
                        <tbody>
                          {supplier360.supplierPayments.map((pay: any) => (
                            <tr key={pay.id} className={look.row}>
                              <td className={`${look.td} font-medium`}>
                                {pay.paymentNumber}
                              </td>
                              <td className={look.td}>
                                {formatDateTime(pay.paymentDate)}
                              </td>
                              <td className={look.td}>
                                {pay.supplierInvoice?.invoiceNumber || "—"}
                              </td>
                              <td className={`${look.td} capitalize`}>
                                {String(pay.paymentMethod || "").replace(/_/g, " ")}
                                {pay.reference && (
                                  <span className="block text-[13px] text-[#63636B] normal-case">
                                    {pay.reference}
                                  </span>
                                )}
                              </td>
                              <td className={`${look.td} text-right font-semibold`}>
                                {moneyText(pay.whtAmount)}
                              </td>
                              <td className={`${look.td} text-right font-medium text-emerald-700`}>
                                {moneyText(pay.amount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ))}

                {activeTab === "ledger" &&
                  (supplier360.vendorLedgerEntries?.length === 0 ? (
                    emptyState("No AP ledger entries posted for this supplier yet.")
                  ) : (
                    <div className="space-y-4">
                      <div className="p-4 bg-[#FBFBFC] rounded-[10px] border border-[#E9EAEE] flex flex-wrap items-center gap-6">
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">
                            Total Invoiced
                          </span>
                          <span className="text-base font-semibold tabular-nums text-zinc-900">
                            {moneyText(supplier360.stats?.totalInvoiced)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">
                            Total Paid
                          </span>
                          <span className="text-base font-semibold tabular-nums text-emerald-700">
                            {moneyText(supplier360.stats?.totalPaid)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">
                            Ledger Balance Payable
                          </span>
                          <span
                            className={cn(
                              "text-base font-semibold tabular-nums",
                              (supplier360.stats?.ledgerBalance || 0) > 0
                                ? "text-[#8A5200]"
                                : "text-emerald-700"
                            )}
                          >
                            {moneyText(supplier360.stats?.ledgerBalance)}
                          </span>
                        </div>
                      </div>
                      <div className="-mx-5 overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr>
                              <th className={look.th}>Posting Date</th>
                              <th className={look.th}>Document #</th>
                              <th className={look.th}>Type</th>
                              <th className={`${look.th} text-right`}>Debit (Paid)</th>
                              <th className={`${look.th} text-right`}>Credit (Bill)</th>
                              <th className={`${look.th} text-right`}>Running Balance</th>
                              <th className={look.th}>Notes</th>
                            </tr>
                          </thead>
                          <tbody>
                            {supplier360.vendorLedgerEntries.map((e: any) => (
                              <tr key={e.id} className={look.row}>
                                <td className={look.td}>
                                  {formatDateTime(e.postingDate)}
                                </td>
                                <td className={`${look.td} font-medium`}>
                                  {e.documentNumber}
                                </td>
                                <td className={look.td}>
                                  <span
                                    className={cn(
                                      "px-2 py-0.5 rounded-full text-[13px] font-medium capitalize",
                                      e.entryType === "payment"
                                        ? "bg-emerald-100 text-emerald-800"
                                        : e.entryType === "bill"
                                          ? "bg-blue-100 text-blue-800"
                                          : "bg-purple-100 text-purple-800"
                                    )}
                                  >
                                    {String(e.entryType || "").replace(/_/g, " ")}
                                  </span>
                                </td>
                                <td className={`${look.td} text-right font-semibold text-emerald-700`}>
                                  {typeof e.debit === "number" && e.debit > 0
                                    ? formatCurrency(e.debit)
                                    : "—"}
                                </td>
                                <td className={`${look.td} text-right font-semibold text-rose-700`}>
                                  {typeof e.credit === "number" && e.credit > 0
                                    ? formatCurrency(e.credit)
                                    : "—"}
                                </td>
                                <td className={`${look.td} text-right font-semibold`}>
                                  {moneyText(e.runningBalance)}
                                </td>
                                <td className={`${look.td} max-w-xs truncate`}>
                                  {e.notes || "—"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function Customers360Page() {
  const { currentPersona, hasPermission } = useRole();
  const canViewCustomers = hasPermission("jobs.view_directory");
  const canCreateCustomer = hasPermission("jobs.create_customer");
  const canCreateJob = hasPermission("jobs.create_job");
  const canPostLedger = hasPermission("accounts.post_entries");
  const canLogInquiry = hasPermission("projects.inquiry") || hasPermission("projects.manage");
  // Suppliers inside Customer 360 (2026-12-24): same gate as the Procurement
  // Vendors tab and the /api/customers/suppliers endpoints, so supplier
  // master/payables data is never widened beyond its current audience.
  const canViewSuppliers =
    hasPermission("procurement.vendor.manage") ||
    hasPermission("procurement.po.create") ||
    hasPermission("procurement.rfq.manage");
  const [partyType, setPartyType] = useState<"customers" | "suppliers">("customers");

  // Deep link: /customers?party=suppliers opens the Suppliers tab directly.
  useEffect(() => {
    if (!canViewSuppliers) return;
    try {
      const party = new URLSearchParams(window.location.search).get("party");
      if (party === "suppliers") setPartyType("suppliers");
    } catch {
      // ignore malformed query strings
    }
  }, [canViewSuppliers]);

  // Customer List State
  const [customers, setCustomers] = useState<any[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);

  // Selected Customer 360 Full Details State
  const [customer360, setCustomer360] = useState<any | null>(null);
  const [loading360, setLoading360] = useState(false);
  const [activeTab, setActiveTab] = useState<"jobs" | "ledger" | "complaints" | "projects" | "equipment">("jobs");

  // Modals & Drawers
  const [isAddCustomerOpen, setIsAddCustomerOpen] = useState(false);
  const [isAddLedgerOpen, setIsAddLedgerOpen] = useState(false);
  const [ledgerEntryType, setLedgerEntryType] = useState<"payment" | "invoice" | "credit_note">("payment");
  // Cash/bank account a payment is received into ("" = the mapped account for the mode).
  const [ledgerReceivingAccount, setLedgerReceivingAccount] = useState("");
  const [cashBankAccounts, setCashBankAccounts] = useState<any[]>([]);
  const [ledgerAmount, setLedgerAmount] = useState("");
  const [ledgerDocNumber, setLedgerDocNumber] = useState("");
  const [ledgerNotes, setLedgerNotes] = useState("");
  const [postingLedger, setPostingLedger] = useState(false);

  const showToast = (msg: string) => {
    toast.success(msg);
  };

  // 1. Fetch Customers Directory
  const fetchCustomers = useCallback(async () => {
    // Pass5 fix-C: Customer 360 list/detail need jobs.view_directory;
    // roles without it must not fire fetches that only 403.
    if (!canViewCustomers) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await fetch(`/api/customers?search=${encodeURIComponent(searchQuery)}`);
      if (res.ok) {
        const data = await res.json();
        setCustomers(Array.isArray(data) ? data : []);
        // Auto-select first customer if none selected
        if (!selectedCustomerId && data.length > 0) {
          setSelectedCustomerId(data[0].id);
        }
      }
    } catch (err) {
      console.error("Failed to load customers:", err);
    } finally {
      setLoading(false);
    }
  }, [searchQuery, selectedCustomerId, canViewCustomers]);

  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);

  // Cash/bank accounts for the ledger-entry payment picker (from the cashbook view,
  // which lists every cash/bank posting account in the chart).
  useEffect(() => {
    // accounting-config is readable by every signed-in role; the
    // cashbook view 403'd (console noise) for salesman etc.
    fetch("/api/accounting-config")
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data.financialAccounts)) {
          setCashBankAccounts(
            data.financialAccounts
              .filter((fa: any) => fa?.ledgerAccount?.code)
              .map((fa: any) => ({ code: fa.ledgerAccount.code, name: fa.name || fa.ledgerAccount.name }))
          );
        }
      })
      .catch(() => null);
  }, []);

  // 2. Fetch Selected Customer 360 History
  const fetchCustomer360 = useCallback(async (customerId: string) => {
    if (!canViewCustomers) return;
    try {
      setLoading360(true);
      const res = await fetch(`/api/customers/${customerId}`);
      if (res.ok) {
        const data = await res.json();
        setCustomer360(data);
      }
    } catch (err) {
      console.error("Failed loading Customer 360:", err);
    } finally {
      setLoading360(false);
    }
  }, [canViewCustomers]);

  useEffect(() => {
    if (selectedCustomerId) {
      fetchCustomer360(selectedCustomerId);
    }
  }, [selectedCustomerId, fetchCustomer360]);

  // 3. Post Direct Customer Ledger Entry
  const handlePostLedgerEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomerId || !ledgerAmount || Number(ledgerAmount) <= 0) return;

    try {
      setPostingLedger(true);
      const res = await fetch(`/api/customers/${selectedCustomerId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryType: ledgerEntryType,
          amount: Number(ledgerAmount),
          documentNumber: ledgerDocNumber || undefined,
          notes: ledgerNotes || undefined,
          // Route a payment into the chosen cash/bank account (the API honours this
          // via CustomerReceiptService.receivingAccount); empty = mapped default.
          receivingAccountCode:
            ledgerEntryType === "payment" && ledgerReceivingAccount ? ledgerReceivingAccount : undefined,
          actorName: currentPersona.name,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to post ledger entry");
      }

      showToast(`Ledger ${ledgerEntryType.toUpperCase()} entry of PKR ${Number(ledgerAmount).toLocaleString()} recorded successfully!`);
      setIsAddLedgerOpen(false);
      setLedgerAmount("");
      setLedgerDocNumber("");
      setLedgerNotes("");
      setLedgerReceivingAccount("");
      fetchCustomer360(selectedCustomerId);
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setPostingLedger(false);
    }
  };

  // Directory Stats Calculations
  const totalCustomers = customers.length;
  const totalActiveJobs = customers.reduce((sum, c) => sum + (c._count?.jobs || 0), 0);
  const topCustomers = [...customers].filter((c) => c._count?.jobs > 0).sort((a, b) => b._count.jobs - a._count.jobs).slice(0, 3);
  const debits = customer360?.stats?.totalDebits || 0;
  const paidPct = debits > 0 ? ((customer360?.stats?.totalCredits || 0) / debits) * 100 : null;

  return (
    <div className="space-y-5 pb-12">
      {/* Page Header */}
      <PageHeader
        clean
        title={partyType === "suppliers" ? "Supplier 360\u00b0" : "Customer 360\u00b0"}
        actions={
          <>
            {canViewSuppliers && (
              <div className={segGroup} role="group" aria-label="Customers or suppliers">
                <button type="button" aria-pressed={partyType === "customers"} onClick={() => setPartyType("customers")} className={seg(partyType === "customers")}>Customers</button>
                <button type="button" aria-pressed={partyType === "suppliers"} onClick={() => setPartyType("suppliers")} className={seg(partyType === "suppliers")}>Suppliers</button>
              </div>
            )}
            {partyType === "customers" && canCreateCustomer && (
              <button type="button" onClick={() => setIsAddCustomerOpen(true)} className={look.primary}><Plus className="h-4 w-4" /> Add Customer</button>
            )}
          </>
        }
      />

      {partyType === "suppliers" && canViewSuppliers ? (
        <Supplier360Panel />
      ) : (
        <>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label="Client base" value={totalCustomers} note="Registered accounts" />
        <Kpi
          label="Work orders"
          value={totalActiveJobs}
          visual={topCustomers.length > 1 ? <Split className="max-w-28" label="Work orders of the busiest customers" parts={[...topCustomers.map((c, i) => ({ value: c._count?.jobs || 0, tone: (["green", "blue", "violet"] as const)[i] })), { value: totalActiveJobs - topCustomers.reduce((n, c) => n + (c._count?.jobs || 0), 0), tone: "grey" as const }]} /> : undefined}
          note={topCustomers.length ? `Most: ${topCustomers[0].name} ${topCustomers[0]._count?.jobs || 0}` : "None yet"}
        />
        <Kpi
          label="Selected client owes"
          value={formatCurrency(customer360?.stats?.ledgerBalance || 0)}
          tone={(customer360?.stats?.ledgerBalance || 0) > 0 ? "amber" : undefined}
          visual={paidPct !== null ? <Ring size={44} label="Paid by this client" value={paidPct} /> : undefined}
          note={paidPct !== null ? `${Math.round(paidPct)}% of ${formatCurrency(customer360?.stats?.totalDebits || 0)} paid` : "Settled or in credit"}
        />
        <Kpi label="Complaints and calls" value={customer360?.stats?.totalFeedbackCalls || 0} note="Selected client" visual={<IconChip tone="green"><MessageSquare /></IconChip>} />
      </div>

      {/* Main Split Layout: Customer Selector Directory (Left) + Customer 360 Hub (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-[290px_minmax(0,1fr)] items-start gap-4">
        <section className={`${look.panel} flex max-h-[420px] flex-col overflow-hidden lg:h-[760px] lg:max-h-none`}>
          <div className="space-y-2.5 p-4">
            <div className="flex items-center justify-between">
              <h2 className={look.title}>Customers ({customers.length})</h2>
              <button type="button" onClick={fetchCustomers} className="grid h-8 w-8 place-items-center rounded-lg text-[#52525B] hover:bg-[#F1F2F5]" title="Refresh list" aria-label="Refresh list"><RefreshCw className="h-4 w-4" /></button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
              <input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Name, phone, address" aria-label="Search" className={`${look.input} !h-9 !pl-9`} />
            </div>
          </div>
          <div className="flex-1 overflow-y-auto border-t border-[#F0F1F4]">
            {loading ? (
              <div className="p-8 text-center text-xs text-[#71717A]">Loading customers...</div>
            ) : customers.length === 0 ? (
              <div className="p-8 text-center text-xs text-[#71717A]">
                {searchQuery ? (
                  <>No customers found matching &quot;{searchQuery}&quot;.</>
                ) : canCreateCustomer ? (
                  <>No customers yet — use Add Customer above to register the first one.</>
                ) : (
                  <>No customers yet. Adding one needs the jobs.create_customer permission — ask an admin to grant it in Settings → Roles.</>
                )}
              </div>
            ) : (
              customers.map((c) => {
                const isSelected = selectedCustomerId === c.id;
                return (
                  <button key={c.id} type="button" aria-current={isSelected || undefined} onClick={() => setSelectedCustomerId(c.id)} className={cn("flex w-full items-center gap-3 border-b border-l-[3px] border-b-[#F0F1F4] px-4 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0D7A5F]", isSelected ? "border-l-[#0D7A5F] bg-[#EFF8F5]" : "border-l-transparent hover:bg-[#FAFBFB]")}>
                    <Initials name={c.name} size={34} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium text-[#18181B]" title={c.name}>{c.name}</span>
                      <span className="block truncate text-[13px] tabular-nums text-[#63636B]">{c.phone}</span>
                      <span className="block truncate text-[13px] text-[#63636B]">{c.addressText}</span>
                    </span>
                    <Count>{c._count?.jobs || 0}</Count>
                  </button>
                );
              })
            )}
          </div>
        </section>

        <div className="min-w-0 bg-white rounded-[14px] border border-[#E9EAEE] overflow-hidden flex flex-col lg:min-h-[760px]">
          {loading360 ? (
            <div className="p-16 text-center text-[13px] text-[#63636B] m-auto">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[#0D7A5F]" />
              Loading complete Customer 360 profile...
            </div>
          ) : !customer360 ? (
            <div className="p-16 text-center text-[13px] text-[#63636B] m-auto">
              Select a customer on the left to inspect complete 360° operations & ledger history.
            </div>
          ) : (
            <div className="flex flex-col h-full">
              {/* Customer 360 Header Profile Card */}
              <div className="p-5 border-b border-[#E9EAEE] ">
                <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                  <div className="flex items-start gap-3.5">
                    <Initials name={customer360.name} size={44} />
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-base font-semibold text-[#18181B] tracking-tight">
                          {customer360.name}
                        </h2>
                        <span className="text-[13px] text-[#63636B]">
                          ID {customer360.id.slice(0, 8)}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-[#63636B]">
                        <a
                          href={`tel:${customer360.phone}`}
                          className="tabular-nums font-semibold text-[#18181B] hover:text-[#0D7A5F] flex items-center gap-1"
                        >
                          <Phone className="w-3.5 h-3.5 text-[#0D7A5F]" />
                          {customer360.phone}
                        </a>
                        {customer360.email && (
                          <a
                            href={`mailto:${customer360.email}`}
                            className="text-[#63636B] hover:text-[#18181B] flex items-center gap-1"
                          >
                            <Mail className="w-3.5 h-3.5 text-[#63636B]" />
                            {customer360.email}
                          </a>
                        )}
                        <span className="flex items-center gap-1">
                          <MapPin className="w-3.5 h-3.5 text-rose-500" />
                          {customer360.addressText}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 xl:shrink-0">
                    {canPostLedger && <button type="button" onClick={() => setIsAddLedgerOpen(true)} className={look.btn}>Post Ledger Entry</button>}
                    {canLogInquiry && <Link href={`/projects/overview?newInquiry=1&customerId=${customer360.id}`} className={look.btn}>Log Project Inquiry</Link>}
                    {canCreateJob && <Link href={`/jobs/new?customerId=${customer360.id}`} className={look.primary}><Plus className="h-4 w-4" /> New Job</Link>}
                    {!canCreateJob && !canPostLedger && !canLogInquiry && <span className={look.sub}>View only. Ask an admin if you need to add jobs, ledger entries or inquiries.</span>}
                  </div>
                </div>
              </div>

              <div className={cn(tabRow, "px-5")}>
                {([
                  ["jobs", "Work Orders", customer360.jobs?.length],
                  ["ledger", "Ledger & Invoices", customer360.customerLedgerEntries?.length],
                  ["complaints", "Feedback", customer360.allFeedbackCalls?.length],
                  ["equipment", "Installed Units", customer360.equipmentHistory?.length],
                  ["projects", "Projects", customer360.projects?.length],
                ] as const).map(([t, label, count]) => (
                  <button key={t} type="button" onClick={() => setActiveTab(t)} aria-current={activeTab === t ? "page" : undefined} className={tab(activeTab === t)}>
                    {label} <Count>{count || 0}</Count>
                  </button>
                ))}
              </div>

              {/* Tab Content Display Area */}
              <div className="flex-1 overflow-y-auto p-5 [&>div>.-mx-5:first-child]:-mt-5 [&>.-mx-5:first-child]:-mt-5">
                {/* TAB 1: WORK ORDERS & JOBS                                       */}
                {activeTab === "jobs" && (
                  <div className="space-y-3">
                    {customer360.jobs?.length === 0 ? (
                      <div className="p-8 text-center text-[13px] text-[#63636B] ">
                        No jobs or service work orders created yet for this customer.
                      </div>
                    ) : (
                      <div className="-mx-5 overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr>
                              <th className={look.th}>Job Number</th>
                              <th className={look.th}>Date</th>
                              <th className={look.th}>Type</th>
                              <th className={look.th}>Technician</th>
                              <th className={look.th}>Status</th>
                              <th className={`${look.th} text-right`}>Billed</th>
                              <th className={`${look.th} text-center`}><span className="sr-only">Action</span></th>
                            </tr>
                          </thead>
                          <tbody>
                            {customer360.jobs.map((job: any) => {
                              const jobTotal = (job.items || []).reduce(
                                (s: number, it: any) =>
                                  s +
                                  (it.quantityActual !== null && it.quantityActual !== undefined
                                    ? it.quantityActual
                                    : it.quantityPlanned) *
                                    it.unitRate,
                                0
                              ) - (job.discountAmount || 0);

                              return (
                                <tr key={job.id} className={look.row}>
                                  <td className={`${look.td} font-medium text-[#0D7A5F]`}>
                                    <Link href={`/jobs/${job.id}`} className={look.link}>
                                      {job.jobNumber}
                                    </Link>
                                    {job.manualJobNumber && (
                                      <span className="text-[13px] text-[#63636B] block">
                                        Manual: {job.manualJobNumber}
                                      </span>
                                    )}
                                  </td>
                                  <td className={look.td}>
                                    {formatDateTime(job.createdAt)}
                                  </td>
                                  <td className={look.td}>
                                    {formatJobType(job.jobType) || job.jobType}
                                  </td>
                                  <td className={look.td}>
                                    {job.assignedTechnician ? (
                                      <span className="inline-flex items-center gap-1 font-medium">
                                        <User className="w-3 h-3 text-[#63636B]" />
                                        {job.assignedTechnician.name}
                                      </span>
                                    ) : (
                                      <span className="text-[#63636B]">Unassigned</span>
                                    )}
                                  </td>
                                  <td className={look.td}>
                                    <Status status={job.status} />
                                  </td>
                                  <td className={`${look.td} text-right font-medium`}>
                                    {formatCurrency(jobTotal)}
                                    <span className="block text-[13px] text-[#63636B] font-normal">
                                      {job.items?.length || 0}{(job.items?.length || 0) === 1 ? " line item" : " line items"}
                                    </span>
                                  </td>
                                  <td className={`${look.td} text-center`}>
                                    <Link href={`/jobs/${job.id}`} className={look.icon} aria-label={`View details of ${job.jobNumber}`} title="View details"><ChevronRight className="h-4 w-4" /></Link>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 2: FINANCIAL SUB-LEDGER & INVOICES                          */}
                {activeTab === "ledger" && (
                  <div className="space-y-4">
                    {/* Ledger Balance Summary Card */}
                    <div className="p-4 bg-[#FBFBFC] rounded-[10px] border border-[#E9EAEE] flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-6">
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">Total Invoiced (Debits)</span>
                          <span className="text-base font-semibold tabular-nums text-zinc-900">
                            {formatCurrency(customer360.stats?.totalDebits || 0)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">Total Payments (Credits)</span>
                          <span className="text-base font-semibold tabular-nums text-emerald-700">
                            {formatCurrency(customer360.stats?.totalCredits || 0)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[13px] font-medium text-[#63636B] block">Net Balance Due</span>
                          <span className={cn(
                            "text-base font-semibold tabular-nums",
                            (customer360.stats?.ledgerBalance || 0) > 0 ? "text-[#8A5200]" : "text-emerald-700"
                          )}>
                            {formatCurrency(customer360.stats?.ledgerBalance || 0)}
                          </span>
                        </div>
                      </div>

                      {canPostLedger ? (
                      <button
                        type="button"
                        onClick={() => setIsAddLedgerOpen(true)}
                        className="px-3.5 py-1.5 rounded-[10px] bg-[#0D7A5F] hover:bg-[#0A624C] text-white font-medium text-[13px] flex items-center gap-1.5 transition"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Entry / Payment</span>
                      </button>
                      ) : (
                        <span className="text-[13px] text-[#63636B]">
                          Posting entries needs the accounts.post_entries permission.
                        </span>
                      )}
                    </div>

                    {customer360.customerLedgerEntries?.length === 0 ? (
                      <div className="p-8 text-center text-[13px] text-[#63636B] ">
                        No financial ledger entries posted for this customer yet.
                      </div>
                    ) : (
                      <div className="-mx-5 overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr>
                              <th className={look.th}>Posting Date</th>
                              <th className={look.th}>Document #</th>
                              <th className={look.th}>Type</th>
                              <th className={`${look.th} text-right`}>Debit (PKR)</th>
                              <th className={`${look.th} text-right`}>Credit (PKR)</th>
                              <th className={`${look.th} text-right`}>Running Balance</th>
                              <th className={look.th}>Notes</th>
                            </tr>
                          </thead>
                          <tbody>
                            {customer360.customerLedgerEntries.map((e: any) => (
                              <tr key={e.id} className={look.row}>
                                <td className={look.td}>
                                  {formatDateTime(e.postingDate)}
                                </td>
                                <td className={`${look.td} font-medium`}>
                                  {e.documentNumber}
                                </td>
                                <td className={look.td}>
                                  <span className={cn(
                                    "px-2 py-0.5 rounded-full text-[13px] font-medium capitalize",
                                    e.entryType === "payment"
                                      ? "bg-emerald-100 text-emerald-800"
                                      : e.entryType === "invoice"
                                      ? "bg-blue-100 text-blue-800"
                                      : "bg-purple-100 text-purple-800"
                                  )}>
                                    {e.entryType}
                                  </span>
                                </td>
                                <td className={`${look.td} text-right font-semibold text-rose-700`}>
                                  {e.debit > 0 ? formatCurrency(e.debit) : "—"}
                                </td>
                                <td className={`${look.td} text-right font-semibold text-emerald-700`}>
                                  {e.credit > 0 ? formatCurrency(e.credit) : "—"}
                                </td>
                                <td className={`${look.td} text-right font-semibold`}>
                                  {formatCurrency(e.runningBalance)}
                                </td>
                                <td className={`${look.td} max-w-xs truncate`}>
                                  {e.notes || "—"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 3: FEEDBACK, QUALITY CALLS & COMPLAINTS                     */}
                {activeTab === "complaints" && (
                  <div className="space-y-3">
                    {customer360.allFeedbackCalls?.length === 0 ? (
                      <div className="p-8 text-center text-[13px] text-[#63636B] ">
                        No quality audit calls or complaints recorded for this customer.
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {customer360.allFeedbackCalls.map((call: any) => (
                          <div
                            key={call.id}
                            className={cn(
                              "p-4 rounded-[10px] border transition",
                              call.outcome === "approved"
                                ? "bg-emerald-50/40 border-emerald-200"
                                : call.outcome === "disapproved"
                                ? "bg-rose-50/40 border-rose-200"
                                : "bg-[#FBFBFC] border-[#E9EAEE]"
                            )}
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className={cn(
                                  "px-2.5 py-0.5 rounded-full text-[13px] font-medium",
                                  call.outcome === "approved"
                                    ? "bg-emerald-100 text-emerald-800"
                                    : call.outcome === "disapproved"
                                    ? "bg-rose-100 text-rose-800"
                                    : "bg-amber-100 text-amber-800"
                                )}>
                                  {call.outcome}
                                </span>
                                <Link
                                  href={`/jobs/${call.jobId}`}
                                  className="text-[13px] tabular-nums font-medium text-[#0D7A5F] hover:underline"
                                >
                                  Ref Work Order: #{call.jobNumber}
                                </Link>
                              </div>

                              <span className="text-[13px] tabular-nums text-[#63636B]">
                                {formatDateTime(call.calledAt)}
                              </span>
                            </div>

                            <div className="mt-2 text-[13px] text-[#18181B] bg-white p-3 rounded-lg border border-zinc-200/80">
                              <span className="font-medium text-[#63636B] text-[13px] block mb-0.5">
                                Client remarks
                              </span>
                              <p className="text-[#3F3F46] leading-relaxed">
                                &ldquo;{call.remarks || "No verbal feedback recorded."}&rdquo;
                              </p>
                            </div>

                            <div className="mt-2 flex items-center justify-between text-[13px] text-[#63636B]">
                              <span>Logged by: <strong>{call.calledBy}</strong> </span>
                              {call.followUpDate && (
                                <span className="text-[#8A5200] font-semibold">
                                  Follow-up scheduled: {formatDateTime(call.followUpDate)}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 4: INSTALLED HVAC EQUIPMENT SERVICE HISTORY                */}
                {activeTab === "equipment" && (
                  <div className="space-y-3">
                    {customer360.equipmentHistory?.length === 0 ? (
                      <div className="p-8 text-center text-[13px] text-[#63636B] ">
                        No equipment units recorded on job specifications yet.
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {customer360.equipmentHistory.map((eq: any, idx: number) => (
                          <div key={idx} className="p-3.5 bg-[#FBFBFC] rounded-[10px] border border-[#E9EAEE] text-[13px] space-y-1.5">
                            <div className="flex items-center justify-between">
                              <span className="font-medium text-zinc-900 text-sm">{eq.type}</span>
                              <span className="text-[13px] tabular-nums bg-white px-2 py-0.5 rounded border border-[#E9EAEE] text-[#0D7A5F] font-medium">
                                Work Order #{eq.jobNumber}
                              </span>
                            </div>
                            <div className="text-[13px] text-zinc-600">
                              <p>Brand: <strong>{eq.brand || "Standard"}</strong> {eq.model && `• Model: ${eq.model}`}</p>
                              {eq.quantity && <p>Units: <strong>{eq.quantity}</strong></p>}
                              {eq.total && <p>Serviced Charge: <strong>{formatCurrency(eq.total)}</strong></p>}
                            </div>
                            <div className="pt-1 border-t border-[#E9EAEE] text-[13px] text-[#63636B] flex items-center justify-between">
                              <span>Tech: {eq.technicianName || "Field Team"}</span>
                              <span>Date: {formatDateTime(eq.serviceDate)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 5: COMMERCIAL PROJECTS & BOQS                               */}
                {activeTab === "projects" && (
                  <div className="space-y-3">
                    {customer360.projects?.length === 0 ? (
                      <div className="p-8 text-center text-[13px] text-[#63636B]  space-y-3">
                        <p>No long-term contracts or commercial HVAC projects linked to this customer.</p>
                        {canLogInquiry && (
                          <Link href={`/projects/overview?newInquiry=1&customerId=${customer360.id}`} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-[13px] font-semibold hover:bg-[#0A624C] transition">
                            <Plus className="w-3.5 h-3.5" /> Log Project Inquiry
                          </Link>
                        )}
                      </div>
                    ) : (
                      <div className="-mx-5 overflow-x-auto">
                        <table className="w-full border-collapse text-left text-sm">
                          <thead>
                            <tr>
                              <th className={look.th}>Project Title</th>
                              <th className={look.th}>Code</th>
                              <th className={look.th}>Stage</th>
                              <th className={look.th}>Site</th>
                              <th className={look.th}>Survey</th>
                              <th className={`${look.th} text-right`}>Contract Value</th>
                              <th className={`${look.th} text-center`}>Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {customer360.projects.map((p: any) => (
                              <tr key={p.id} className={look.row}>
                                <td className={`${look.td} font-medium`}>
                                  <Link href={`/projects/flow?project=${p.id}`} className="hover:text-[#0D7A5F] hover:underline">{p.name}</Link>
                                </td>
                                <td className={look.td}>{p.projectNumber || p.code || "—"}</td>
                                <td className={look.td}>{p.stage || "—"}</td>
                                <td className={look.td}>{p.siteAddress || "—"}</td>
                                <td className={look.td}>{p.surveyDate ? new Date(p.surveyDate).toLocaleDateString("en-GB") : "—"}</td>
                                <td className={`${look.td} text-right font-medium`}>
                                  {p.stage === "inquiry" ? "—" : formatCurrency(p.contractValue || 0)}
                                </td>
                                <td className={`${look.td} text-center`}>
                                  <span className="px-2 py-0.5 rounded-full text-[13px] font-medium bg-emerald-100 text-emerald-800">
                                    {p.status}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

        </>
      )}

      {/* MODAL: POST CUSTOMER LEDGER ENTRY */}
      {isAddLedgerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in">
          <div className="bg-white rounded-[14px] max-w-md w-full p-5 space-y-4 shadow-2xl border border-[#E9EAEE]">
            <div className="flex items-center justify-between pb-2 border-b border-zinc-100">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-[10px] bg-emerald-50 text-[#0D7A5F] flex items-center justify-center">
                  <CreditCard className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-medium text-zinc-900">Post Ledger Entry</h3>
                  <p className="text-[13px] text-[#63636B]">Record customer payment, receipt, or balance adjustment</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAddLedgerOpen(false)}
                className="p-1 rounded-md text-[#63636B] hover:text-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handlePostLedgerEntry} className="space-y-3.5">
              <div>
                <label className="text-[13px] font-semibold text-zinc-800 block mb-1">
                  Entry Type *
                </label>
                <select
                  value={ledgerEntryType}
                  onChange={(e: any) => setLedgerEntryType(e.target.value)}
                  className="w-full p-2.5 rounded-[10px] border border-[#E9EAEE] text-[13px] bg-[#FBFBFC] focus:bg-white focus:border-[#0D7A5F] outline-none"
                >
                  <option value="payment">Payment Received (Credit Client)</option>
                  <option value="invoice">Manual Invoice / Bill (Debit Client)</option>
                  <option value="credit_note">Credit Note / Rebate (Credit Client)</option>
                </select>
              </div>

              {ledgerEntryType === "payment" && (
                <div>
                  <label className="text-[13px] font-semibold text-zinc-800 block mb-1">
                    Received Into (Cash / Bank Account)
                  </label>
                  <select
                    value={ledgerReceivingAccount}
                    onChange={(e) => setLedgerReceivingAccount(e.target.value)}
                    className="w-full p-2.5 rounded-[10px] border border-[#E9EAEE] text-[13px] bg-[#FBFBFC] focus:bg-white focus:border-[#0D7A5F] outline-none"
                  >
                    <option value="">Auto — mapped account for the payment mode</option>
                    {cashBankAccounts.map((acc: any) => (
                      <option key={acc.id || acc.code} value={acc.code}>
                        {acc.code} — {acc.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div>
                <label className="text-[13px] font-semibold text-zinc-800 block mb-1">
                  Amount (PKR) *
                </label>
                <input
                  type="number"
                  required
                  min="1"
                  step="0.01"
                  value={ledgerAmount}
                  onChange={(e) => setLedgerAmount(e.target.value)}
                  placeholder="e.g. 5000"
                  className="w-full p-2.5 rounded-[10px] border border-[#E9EAEE] text-[13px] tabular-nums font-medium focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div>
                <label className="text-[13px] font-semibold text-zinc-800 block mb-1">
                  Document Number (Optional)
                </label>
                <input
                  type="text"
                  value={ledgerDocNumber}
                  onChange={(e) => setLedgerDocNumber(e.target.value)}
                  placeholder="e.g. REC-2026-9041"
                  className="w-full p-2.5 rounded-[10px] border border-[#E9EAEE] text-[13px] tabular-nums focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div>
                <label className="text-[13px] font-semibold text-zinc-800 block mb-1">
                  Description / Remarks
                </label>
                <textarea
                  value={ledgerNotes}
                  onChange={(e) => setLedgerNotes(e.target.value)}
                  rows={2}
                  placeholder="e.g. Advance cash received for compressor replacement"
                  className="w-full p-2.5 rounded-[10px] border border-[#E9EAEE] text-[13px] focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-100">
                <button
                  type="button"
                  onClick={() => setIsAddLedgerOpen(false)}
                  className="px-3.5 py-2 text-[13px] font-semibold text-zinc-600 hover:bg-zinc-100 rounded-[10px]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={postingLedger}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-[13px] font-medium rounded-[10px] transition"
                >
                  {postingLedger ? "Posting..." : "Confirm & Post"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Global Quick Add Customer Drawer */}
      <AddCustomerDrawer
        isOpen={isAddCustomerOpen}
        onClose={() => setIsAddCustomerOpen(false)}
        onCustomerCreated={(c) => {
          showToast(`Customer "${c.name}" added successfully.`);
          fetchCustomers();
          setSelectedCustomerId(c.id);
        }}
      />
    </div>
  );
}
