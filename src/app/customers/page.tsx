"use client";

import React, { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import AddCustomerDrawer from "@/components/drawers/AddCustomerDrawer";
import { formatCurrency, formatDateTime, formatJobType, cn } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import toast from "@/lib/toast";
import { notify } from "@/lib/notify";
import {
  Users,
  Search,
  Plus,
  Phone,
  MapPin,
  Mail,
  Calendar,
  Briefcase,
  Receipt,
  MessageSquare,
  FolderGit2,
  Layers,
  ExternalLink,
  ChevronRight,
  CheckCircle2,
  Clock,
  AlertTriangle,
  CreditCard,
  X,
  RefreshCw,
  FileCheck,
  User,
  ShieldCheck,
  ArrowDownLeft,
  ArrowUpRight,
  Building2,
  ShoppingCart,
  Landmark,
} from "lucide-react";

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

  const tabButton = (
    tab: "pos" | "invoices" | "payments" | "ledger",
    label: string,
    Icon: any
  ) => (
    <button
      type="button"
      onClick={() => setActiveTab(tab)}
      className={cn(
        "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
        activeTab === tab
          ? "border-[#0D7A5F] text-[#0D7A5F]"
          : "border-transparent text-[#71717A] hover:text-[#18181B]"
      )}
    >
      <Icon className="w-4 h-4" />
      <span>{label}</span>
    </button>
  );

  const emptyState = (text: string) => (
    <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl">
      {text}
    </div>
  );

  return (
    <div className="space-y-5">
      {/* Top Metric Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">
        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Total Suppliers
          </span>
          <p className="text-2xl font-black text-[#18181B] mt-1 font-mono">{suppliers.length}</p>
          <span className="text-[11px] text-emerald-700 font-medium">Vendor master records</span>
        </div>
        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Purchase Orders
          </span>
          <p className="text-2xl font-black text-[#0D7A5F] mt-1 font-mono">
            {suppliers.reduce((sum, s) => sum + (s._count?.purchaseOrders || 0), 0)}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">Across listed suppliers</span>
        </div>
        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Total Payable (Ledger)
          </span>
          <p
            className={cn(
              "text-2xl font-black mt-1 font-mono",
              totalPayable > 0 ? "text-amber-600" : "text-emerald-700"
            )}
          >
            {suppliers.some((s) => typeof s.ledgerBalance === "number")
              ? formatCurrency(totalPayable)
              : "—"}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">
            {totalPayable > 0 ? "Owed to suppliers" : "Settled / In Advance"}
          </span>
        </div>
        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Selected Supplier Balance
          </span>
          <p
            className={cn(
              "text-2xl font-black mt-1 font-mono",
              (supplier360?.stats?.ledgerBalance || 0) > 0 ? "text-amber-600" : "text-emerald-700"
            )}
          >
            {moneyText(supplier360?.stats?.ledgerBalance)}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">
            {(supplier360?.stats?.ledgerBalance || 0) > 0 ? "Payable Due" : "Settled / In Advance"}
          </span>
        </div>
      </div>

      {/* Main Split Layout: Supplier Directory (Left) + Supplier 360 Hub (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div className="lg:col-span-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-sm overflow-hidden flex flex-col h-[760px]">
          <div className="p-3.5 border-b border-[#E4E4E7] bg-[#FAFAFA] space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Supplier List ({suppliers.length})
              </span>
              <button
                type="button"
                onClick={fetchSuppliers}
                className="p-1 rounded-md text-[#71717A] hover:text-black hover:bg-zinc-200/60 transition"
                title="Refresh list"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#A1A1AA] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search name, contact, phone, category..."
                className="w-full h-9 pl-9 pr-3 rounded-xl border border-[#E4E4E7] bg-white text-xs focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-emerald-500/10"
              />
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-[#F4F4F5]">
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
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => setSelectedSupplierId(s.id)}
                    className={cn(
                      "w-full text-left p-3.5 transition flex items-start justify-between gap-2",
                      isSelected
                        ? "bg-emerald-50/70 border-l-4 border-l-[#0D7A5F]"
                        : "hover:bg-zinc-50/80"
                    )}
                  >
                    <div className="overflow-hidden mr-1">
                      <p className="font-bold text-xs text-[#18181B] truncate">{s.name}</p>
                      <p className="text-[11px] text-[#71717A] flex items-center gap-1 mt-0.5 truncate">
                        <Building2 className="w-3 h-3 text-[#0D7A5F] shrink-0" />
                        {s.category}
                        {s.vendorCode ? ` · ${s.vendorCode}` : ""}
                      </p>
                      <p className="text-[10px] text-[#A1A1AA] truncate mt-0.5">
                        {s.contactPerson || s.phone || s.email || s.addressText || "—"}
                      </p>
                    </div>
                    <div className="flex flex-col items-end shrink-0 gap-1">
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700 font-bold border border-zinc-200">
                        {s._count?.purchaseOrders || 0} POs
                      </span>
                      {typeof s.ledgerBalance === "number" && s.ledgerBalance !== 0 && (
                        <span
                          className={cn(
                            "text-[10px] font-mono font-bold",
                            s.ledgerBalance > 0 ? "text-amber-600" : "text-emerald-700"
                          )}
                        >
                          {formatCurrency(s.ledgerBalance)}
                        </span>
                      )}
                      <ChevronRight
                        className={cn(
                          "w-3.5 h-3.5 transition",
                          isSelected ? "text-[#0D7A5F] translate-x-0.5" : "text-zinc-300"
                        )}
                      />
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        <div className="lg:col-span-8 bg-white rounded-2xl border border-[#E4E4E7] shadow-sm overflow-hidden flex flex-col min-h-[760px]">
          {loading360 ? (
            <div className="p-16 text-center text-xs text-[#71717A] m-auto">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[#0D7A5F]" />
              Loading complete Supplier 360 profile...
            </div>
          ) : !supplier360 ? (
            <div className="p-16 text-center text-xs text-[#71717A] m-auto">
              Select a supplier on the left to inspect purchase orders, invoices, payments and
              ledger history.
            </div>
          ) : (
            <div className="flex flex-col h-full">
              <div className="p-5 border-b border-[#E4E4E7] bg-gradient-to-r from-zinc-50 via-white to-emerald-50/30">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-3.5">
                    <div className="w-13 h-13 rounded-2xl bg-[#0D7A5F] text-white flex items-center justify-center font-bold text-lg shadow-md shadow-emerald-950/20 shrink-0">
                      {supplier360.name?.slice(0, 2).toUpperCase()}
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-base sm:text-lg font-black text-[#18181B] tracking-tight">
                          {supplier360.name}
                        </h2>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold border border-emerald-200">
                          {supplier360.vendorCode || `ID: ${supplier360.id.slice(0, 8)}`}
                        </span>
                        <span
                          className={cn(
                            "text-[10px] font-mono px-2 py-0.5 rounded-full font-bold border",
                            supplier360.status === "Active"
                              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                              : "bg-rose-50 text-rose-700 border-rose-200"
                          )}
                        >
                          {supplier360.status}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#71717A]">
                        {supplier360.contactPerson && (
                          <span className="font-semibold text-[#18181B]">{supplier360.contactPerson}</span>
                        )}
                        {supplier360.phone && (
                          <a
                            href={`tel:${supplier360.phone}`}
                            className="font-mono font-semibold text-[#18181B] hover:text-[#0D7A5F] flex items-center gap-1"
                          >
                            <Phone className="w-3.5 h-3.5 text-[#0D7A5F]" />
                            {supplier360.phone}
                          </a>
                        )}
                        {supplier360.email && (
                          <a
                            href={`mailto:${supplier360.email}`}
                            className="text-[#71717A] hover:text-[#18181B] flex items-center gap-1"
                          >
                            <Mail className="w-3.5 h-3.5 text-[#A1A1AA]" />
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
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[#71717A]">
                        <span>Category: {supplier360.category}</span>
                        <span>
                          Terms: {supplier360.paymentTerms || "Net 30"}
                          {supplier360.paymentTermsDays ? ` (${supplier360.paymentTermsDays} days)` : ""}
                        </span>
                        {supplier360.ntnNumber && <span>NTN: {supplier360.ntnNumber}</span>}
                        {supplier360.strnNumber && <span>STRN: {supplier360.strnNumber}</span>}
                        {supplier360.bankName && (
                          <span className="flex items-center gap-1">
                            <Landmark className="w-3 h-3 text-[#A1A1AA]" />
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
                      className="px-3 py-1.5 rounded-xl bg-white hover:bg-zinc-50 border border-[#E4E4E7] text-xs font-semibold text-zinc-800 flex items-center gap-1 transition"
                    >
                      <Building2 className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      <span>Manage in Procurement</span>
                    </Link>
                  </div>
                </div>

                <div className="mt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="p-3 bg-white rounded-xl border border-[#E4E4E7]">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Open POs
                    </span>
                    <p className="text-lg font-black text-[#18181B] font-mono">
                      {supplier360.stats?.openPurchaseOrders || 0}
                      <span className="text-[11px] text-[#71717A] font-semibold">
                        {" "}
                        / {supplier360.stats?.totalPurchaseOrders || 0} total
                      </span>
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-xl border border-[#E4E4E7]">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Total Invoiced
                    </span>
                    <p className="text-lg font-black text-[#18181B] font-mono">
                      {moneyText(supplier360.stats?.totalInvoiced)}
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-xl border border-[#E4E4E7]">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      Outstanding Invoices
                    </span>
                    <p className="text-lg font-black text-amber-600 font-mono">
                      {moneyText(supplier360.stats?.outstandingInvoices)}
                    </p>
                  </div>
                  <div className="p-3 bg-white rounded-xl border border-[#E4E4E7]">
                    <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
                      WHT Withheld
                    </span>
                    <p className="text-lg font-black text-[#18181B] font-mono">
                      {moneyText(supplier360.stats?.whtWithheld)}
                    </p>
                  </div>
                </div>
                {costsMasked && (
                  <p className="mt-3 text-[11px] text-[#71717A] italic">
                    Amounts are hidden — viewing supplier costs needs the
                    procurement.costs.view permission.
                  </p>
                )}
              </div>

              <div className="px-5 border-b border-[#E4E4E7] bg-white flex items-center gap-6 overflow-x-auto text-xs font-bold">
                {tabButton(
                  "pos",
                  `Purchase Orders (${supplier360.stats?.totalPurchaseOrders || 0})`,
                  ShoppingCart
                )}
                {tabButton(
                  "invoices",
                  `Supplier Invoices (${supplier360.stats?.totalInvoices || 0})`,
                  FileCheck
                )}
                {tabButton(
                  "payments",
                  `Payments (${supplier360.stats?.totalPayments || 0})`,
                  CreditCard
                )}
                {tabButton(
                  "ledger",
                  `AP Ledger (${supplier360.vendorLedgerEntries?.length || 0})`,
                  Receipt
                )}
              </div>

              <div className="flex-1 p-5 overflow-y-auto">
                {activeTab === "pos" &&
                  (supplier360.purchaseOrders?.length === 0 ? (
                    emptyState("No purchase orders raised for this supplier yet.")
                  ) : (
                    <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                            <th className="py-2.5 px-3">PO Number</th>
                            <th className="py-2.5 px-3">Date</th>
                            <th className="py-2.5 px-3">Expected Delivery</th>
                            <th className="py-2.5 px-3">Status</th>
                            <th className="py-2.5 px-3 text-right">Total</th>
                            <th className="py-2.5 px-3 text-right">Net Payable</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                          {supplier360.purchaseOrders.map((po: any) => (
                            <tr key={po.id} className="hover:bg-[#FAFAFA] transition">
                              <td className="py-3 px-3 font-mono font-bold text-[#0D7A5F]">
                                <Link href="/procurement?tab=pos" className="hover:underline">
                                  {po.poNumber}
                                </Link>
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                                {formatDateTime(po.poDate)}
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                                {po.expectedDeliveryDate ? formatDateTime(po.expectedDeliveryDate) : "—"}
                              </td>
                              <td className="py-3 px-3">
                                <StatusBadge status={po.status} />
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold">
                                {moneyText(po.totalAmount)}
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold">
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
                    <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                            <th className="py-2.5 px-3">Invoice</th>
                            <th className="py-2.5 px-3">Date / Due</th>
                            <th className="py-2.5 px-3">PO</th>
                            <th className="py-2.5 px-3">Match / Payment</th>
                            <th className="py-2.5 px-3 text-right">Total</th>
                            <th className="py-2.5 px-3 text-right">Paid</th>
                            <th className="py-2.5 px-3 text-right">Outstanding</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                          {supplier360.supplierInvoices.map((inv: any) => (
                            <tr key={inv.id} className="hover:bg-[#FAFAFA] transition">
                              <td className="py-3 px-3 font-mono font-bold text-[#18181B]">
                                {inv.invoiceNumber}
                                <span className="block text-[10px] text-[#A1A1AA] font-normal">
                                  {inv.referenceNumber}
                                </span>
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                                {formatDateTime(inv.invoiceDate)}
                                {inv.dueDate && (
                                  <span className="block">Due {formatDateTime(inv.dueDate)}</span>
                                )}
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px]">
                                {inv.po?.poNumber || "Direct bill"}
                              </td>
                              <td className="py-3 px-3">
                                <StatusBadge status={inv.matchStatus} />
                                <span className="block text-[10px] text-[#71717A] mt-1 capitalize">
                                  {String(inv.paymentStatus || "").replace(/_/g, " ")}
                                </span>
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold">
                                {moneyText(inv.totalAmount)}
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-semibold text-emerald-700">
                                {moneyText(inv.paidAmount)}
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold text-amber-600">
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
                    <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs overflow-x-auto">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                            <th className="py-2.5 px-3">Payment</th>
                            <th className="py-2.5 px-3">Date</th>
                            <th className="py-2.5 px-3">Against Invoice</th>
                            <th className="py-2.5 px-3">Method / Reference</th>
                            <th className="py-2.5 px-3 text-right">WHT</th>
                            <th className="py-2.5 px-3 text-right">Amount</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                          {supplier360.supplierPayments.map((pay: any) => (
                            <tr key={pay.id} className="hover:bg-[#FAFAFA] transition">
                              <td className="py-3 px-3 font-mono font-bold text-[#18181B]">
                                {pay.paymentNumber}
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                                {formatDateTime(pay.paymentDate)}
                              </td>
                              <td className="py-3 px-3 font-mono text-[11px]">
                                {pay.supplierInvoice?.invoiceNumber || "—"}
                              </td>
                              <td className="py-3 px-3 capitalize">
                                {String(pay.paymentMethod || "").replace(/_/g, " ")}
                                {pay.reference && (
                                  <span className="block text-[10px] text-[#A1A1AA] normal-case">
                                    {pay.reference}
                                  </span>
                                )}
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-semibold">
                                {moneyText(pay.whtAmount)}
                              </td>
                              <td className="py-3 px-3 text-right font-mono font-bold text-emerald-700">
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
                      <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-200 flex flex-wrap items-center gap-6">
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">
                            Total Invoiced
                          </span>
                          <span className="text-base font-black font-mono text-zinc-900">
                            {moneyText(supplier360.stats?.totalInvoiced)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">
                            Total Paid
                          </span>
                          <span className="text-base font-black font-mono text-emerald-700">
                            {moneyText(supplier360.stats?.totalPaid)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">
                            Ledger Balance Payable
                          </span>
                          <span
                            className={cn(
                              "text-base font-black font-mono",
                              (supplier360.stats?.ledgerBalance || 0) > 0
                                ? "text-amber-700"
                                : "text-emerald-700"
                            )}
                          >
                            {moneyText(supplier360.stats?.ledgerBalance)}
                          </span>
                        </div>
                      </div>
                      <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs overflow-x-auto">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase font-mono">
                              <th className="py-2.5 px-3">Posting Date</th>
                              <th className="py-2.5 px-3">Document #</th>
                              <th className="py-2.5 px-3">Type</th>
                              <th className="py-2.5 px-3 text-right">Debit (Paid)</th>
                              <th className="py-2.5 px-3 text-right">Credit (Bill)</th>
                              <th className="py-2.5 px-3 text-right">Running Balance</th>
                              <th className="py-2.5 px-3">Notes</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                            {supplier360.vendorLedgerEntries.map((e: any) => (
                              <tr key={e.id} className="hover:bg-[#FAFAFA] transition">
                                <td className="py-2.5 px-3 font-mono text-[11px] text-[#71717A]">
                                  {formatDateTime(e.postingDate)}
                                </td>
                                <td className="py-2.5 px-3 font-mono font-bold text-[#18181B]">
                                  {e.documentNumber}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span
                                    className={cn(
                                      "px-2 py-0.5 rounded text-[10px] font-bold uppercase",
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
                                <td className="py-2.5 px-3 text-right font-mono font-semibold text-emerald-700">
                                  {typeof e.debit === "number" && e.debit > 0
                                    ? formatCurrency(e.debit)
                                    : "—"}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-semibold text-rose-700">
                                  {typeof e.credit === "number" && e.credit > 0
                                    ? formatCurrency(e.credit)
                                    : "—"}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-black text-zinc-900">
                                  {moneyText(e.runningBalance)}
                                </td>
                                <td className="py-2.5 px-3 text-[11px] text-[#71717A] max-w-xs truncate">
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

  return (
    <div className="space-y-5 pb-12">
      {/* Page Header */}
      <PageHeader
        title={
          partyType === "suppliers"
            ? "Supplier 360° Records & History"
            : "Customer 360° Records & History"
        }
        subtitle={
          partyType === "suppliers"
            ? "Comprehensive 360-degree view of supplier purchase orders, invoices, payments, and AP ledger."
            : "Comprehensive 360-degree view of client work orders, accounts ledger, service complaints, and warranty history."
        }
        actions={
          <div className="flex items-center gap-2">
            {partyType === "customers" && canCreateCustomer && (
            <button
              onClick={() => setIsAddCustomerOpen(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-xl text-xs font-bold shadow-sm shadow-emerald-900/10 transition"
            >
              <Plus className="w-4 h-4" />
              <span>Add Customer</span>
            </button>
            )}
          </div>
        }
      />

      {/* Customers | Suppliers switch (suppliers only for vendor-gate holders) */}
      {canViewSuppliers && (
        <div className="inline-flex items-center gap-1 p-1 bg-white border border-[#E4E4E7] rounded-xl shadow-2xs">
          <button
            type="button"
            onClick={() => setPartyType("customers")}
            className={cn(
              "flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold transition",
              partyType === "customers"
                ? "bg-[#0D7A5F] text-white shadow-sm"
                : "text-[#71717A] hover:text-[#18181B] hover:bg-zinc-100"
            )}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Customers</span>
          </button>
          <button
            type="button"
            onClick={() => setPartyType("suppliers")}
            className={cn(
              "flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-bold transition",
              partyType === "suppliers"
                ? "bg-[#0D7A5F] text-white shadow-sm"
                : "text-[#71717A] hover:text-[#18181B] hover:bg-zinc-100"
            )}
          >
            <Building2 className="w-3.5 h-3.5" />
            <span>Suppliers</span>
          </button>
        </div>
      )}

      {partyType === "suppliers" && canViewSuppliers ? (
        <Supplier360Panel />
      ) : (
        <>
      {/* Top Metric Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3.5">
        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Total Client Base
          </span>
          <p className="text-2xl font-black text-[#18181B] mt-1 font-mono">
            {totalCustomers}
          </p>
          <span className="text-[11px] text-emerald-700 font-medium">Registered Accounts</span>
        </div>

        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Total Work Orders
          </span>
          <p className="text-2xl font-black text-[#0D7A5F] mt-1 font-mono">
            {totalActiveJobs}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">Historical executions</span>
        </div>

        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Selected Client Balance
          </span>
          <p className={cn(
            "text-2xl font-black mt-1 font-mono",
            (customer360?.stats?.ledgerBalance || 0) > 0 ? "text-amber-600" : "text-emerald-700"
          )}>
            {formatCurrency(customer360?.stats?.ledgerBalance || 0)}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">
            {(customer360?.stats?.ledgerBalance || 0) > 0 ? "Receivable Due" : "Settled / In Credit"}
          </span>
        </div>

        <div className="p-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-2xs">
          <span className="text-[10px] font-bold text-[#71717A] uppercase tracking-wider block">
            Complaints / Inquiries
          </span>
          <p className="text-2xl font-black text-[#18181B] mt-1 font-mono">
            {customer360?.stats?.totalFeedbackCalls || 0}
          </p>
          <span className="text-[11px] text-[#71717A] font-medium">Call center records</span>
        </div>
      </div>

      {/* Main Split Layout: Customer Selector Directory (Left) + Customer 360 Hub (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* ========================================================================= */}
        {/* LEFT COLUMN: CUSTOMER DIRECTORY LIST (col-span-4)                         */}
        {/* ========================================================================= */}
        <div className="lg:col-span-4 bg-white rounded-2xl border border-[#E4E4E7] shadow-sm overflow-hidden flex flex-col h-[760px]">
          {/* List Search Header */}
          <div className="p-3.5 border-b border-[#E4E4E7] bg-[#FAFAFA] space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-[#18181B] uppercase tracking-wider flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Customer List ({customers.length})
              </span>
              <button
                type="button"
                onClick={fetchCustomers}
                className="p-1 rounded-md text-[#71717A] hover:text-black hover:bg-zinc-200/60 transition"
                title="Refresh list"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#A1A1AA] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search name, phone, address..."
                className="w-full h-9 pl-9 pr-3 rounded-xl border border-[#E4E4E7] bg-white text-xs focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-emerald-500/10"
              />
            </div>
          </div>

          {/* Customer Items Scrollable List */}
          <div className="flex-1 overflow-y-auto divide-y divide-[#F4F4F5]">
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
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedCustomerId(c.id)}
                    className={cn(
                      "w-full text-left p-3.5 transition flex items-start justify-between gap-2",
                      isSelected
                        ? "bg-emerald-50/70 border-l-4 border-l-[#0D7A5F]"
                        : "hover:bg-zinc-50/80"
                    )}
                  >
                    <div className="overflow-hidden mr-1">
                      <p className="font-bold text-xs text-[#18181B] truncate">{c.name}</p>
                      <p className="text-[11px] text-[#71717A] font-mono flex items-center gap-1 mt-0.5">
                        <Phone className="w-3 h-3 text-[#0D7A5F]" />
                        {c.phone}
                      </p>
                      <p className="text-[10px] text-[#A1A1AA] truncate mt-0.5">
                        {c.addressText}
                      </p>
                    </div>

                    <div className="flex flex-col items-end shrink-0 gap-1">
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700 font-bold border border-zinc-200">
                        {c._count?.jobs || 0} jobs
                      </span>
                      <ChevronRight className={cn(
                        "w-3.5 h-3.5 transition",
                        isSelected ? "text-[#0D7A5F] translate-x-0.5" : "text-zinc-300"
                      )} />
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* ========================================================================= */}
        {/* RIGHT COLUMN: COMPLETE 360° PROFILE HUB (col-span-8)                      */}
        {/* ========================================================================= */}
        <div className="lg:col-span-8 bg-white rounded-2xl border border-[#E4E4E7] shadow-sm overflow-hidden flex flex-col min-h-[760px]">
          {loading360 ? (
            <div className="p-16 text-center text-xs text-[#71717A] m-auto">
              <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2 text-[#0D7A5F]" />
              Loading complete Customer 360 profile...
            </div>
          ) : !customer360 ? (
            <div className="p-16 text-center text-xs text-[#71717A] m-auto">
              Select a customer on the left to inspect complete 360° operations & ledger history.
            </div>
          ) : (
            <div className="flex flex-col h-full">
              {/* Customer 360 Header Profile Card */}
              <div className="p-5 border-b border-[#E4E4E7] bg-gradient-to-r from-zinc-50 via-white to-emerald-50/30">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-3.5">
                    <div className="w-13 h-13 rounded-2xl bg-[#0D7A5F] text-white flex items-center justify-center font-bold text-lg shadow-md shadow-emerald-950/20 shrink-0">
                      {customer360.name?.slice(0, 2).toUpperCase()}
                    </div>
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-base sm:text-lg font-black text-[#18181B] tracking-tight">
                          {customer360.name}
                        </h2>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-bold border border-emerald-200">
                          ID: {customer360.id.slice(0, 8)}
                        </span>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#71717A]">
                        <a
                          href={`tel:${customer360.phone}`}
                          className="font-mono font-semibold text-[#18181B] hover:text-[#0D7A5F] flex items-center gap-1"
                        >
                          <Phone className="w-3.5 h-3.5 text-[#0D7A5F]" />
                          {customer360.phone}
                        </a>
                        {customer360.email && (
                          <a
                            href={`mailto:${customer360.email}`}
                            className="text-[#71717A] hover:text-[#18181B] flex items-center gap-1"
                          >
                            <Mail className="w-3.5 h-3.5 text-[#A1A1AA]" />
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

                  {/* Header Action Buttons */}
                  <div className="flex items-center gap-2 shrink-0">
                    {canLogInquiry && (
                    <Link
                      href={`/projects/overview?newInquiry=1&customerId=${customer360.id}`}
                      className="px-3 py-1.5 rounded-xl bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold flex items-center gap-1 shadow-xs transition"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Log Project Inquiry</span>
                    </Link>
                    )}
                    {canCreateJob && (
                    <Link
                      href={`/jobs/new?customerId=${customer360.id}`}
                      className="px-3 py-1.5 rounded-xl bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold flex items-center gap-1 shadow-xs transition"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>New Job</span>
                    </Link>
                    )}
                    {canPostLedger && (
                    <button
                      type="button"
                      onClick={() => setIsAddLedgerOpen(true)}
                      className="px-3 py-1.5 rounded-xl bg-white hover:bg-zinc-50 border border-[#E4E4E7] text-xs font-semibold text-zinc-800 flex items-center gap-1 transition"
                    >
                      <CreditCard className="w-3.5 h-3.5 text-[#0D7A5F]" />
                      <span>Post Ledger Entry</span>
                    </button>
                    )}
                    {!canCreateJob && !canPostLedger && !canLogInquiry && (
                      <span className="text-[11px] text-[#71717A] italic">
                        View only — New Job needs jobs.create_job, ledger entries need accounts.post_entries, project inquiries need projects.inquiry.
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* 360 Navigation Tabs */}
              <div className="px-5 border-b border-[#E4E4E7] bg-white flex items-center gap-6 overflow-x-auto text-xs font-bold">
                <button
                  type="button"
                  onClick={() => setActiveTab("jobs")}
                  className={cn(
                    "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
                    activeTab === "jobs"
                      ? "border-[#0D7A5F] text-[#0D7A5F]"
                      : "border-transparent text-[#71717A] hover:text-[#18181B]"
                  )}
                >
                  <Briefcase className="w-4 h-4" />
                  <span>Work Orders & Jobs ({customer360.jobs?.length || 0})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab("ledger")}
                  className={cn(
                    "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
                    activeTab === "ledger"
                      ? "border-[#0D7A5F] text-[#0D7A5F]"
                      : "border-transparent text-[#71717A] hover:text-[#18181B]"
                  )}
                >
                  <Receipt className="w-4 h-4" />
                  <span>Sub-Ledger & Invoices ({customer360.customerLedgerEntries?.length || 0})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab("complaints")}
                  className={cn(
                    "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
                    activeTab === "complaints"
                      ? "border-[#0D7A5F] text-[#0D7A5F]"
                      : "border-transparent text-[#71717A] hover:text-[#18181B]"
                  )}
                >
                  <MessageSquare className="w-4 h-4" />
                  <span>Feedback & Complaints ({customer360.allFeedbackCalls?.length || 0})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab("equipment")}
                  className={cn(
                    "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
                    activeTab === "equipment"
                      ? "border-[#0D7A5F] text-[#0D7A5F]"
                      : "border-transparent text-[#71717A] hover:text-[#18181B]"
                  )}
                >
                  <Layers className="w-4 h-4" />
                  <span>Installed Units ({customer360.equipmentHistory?.length || 0})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setActiveTab("projects")}
                  className={cn(
                    "py-3.5 border-b-2 flex items-center gap-2 transition whitespace-nowrap",
                    activeTab === "projects"
                      ? "border-[#0D7A5F] text-[#0D7A5F]"
                      : "border-transparent text-[#71717A] hover:text-[#18181B]"
                  )}
                >
                  <FolderGit2 className="w-4 h-4" />
                  <span>Projects ({customer360.projects?.length || 0})</span>
                </button>
              </div>

              {/* Tab Content Display Area */}
              <div className="flex-1 p-5 overflow-y-auto">
                {/* =============================================================== */}
                {/* TAB 1: WORK ORDERS & JOBS                                       */}
                {/* =============================================================== */}
                {activeTab === "jobs" && (
                  <div className="space-y-3">
                    {customer360.jobs?.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl">
                        No jobs or service work orders created yet for this customer.
                      </div>
                    ) : (
                      <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                              <th className="py-2.5 px-3">Job Number</th>
                              <th className="py-2.5 px-3">Date</th>
                              <th className="py-2.5 px-3">Type</th>
                              <th className="py-2.5 px-3">Assigned Tech</th>
                              <th className="py-2.5 px-3">Status</th>
                              <th className="py-2.5 px-3 text-right">Items / Billed</th>
                              <th className="py-2.5 px-3 text-center">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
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
                                <tr key={job.id} className="hover:bg-[#FAFAFA] transition">
                                  <td className="py-3 px-3 font-mono font-bold text-[#0D7A5F]">
                                    <Link href={`/jobs/${job.id}`} className="hover:underline flex items-center gap-1">
                                      {job.jobNumber}
                                      <ExternalLink className="w-3 h-3 text-[#A1A1AA]" />
                                    </Link>
                                    {job.manualJobNumber && (
                                      <span className="text-[10px] text-[#A1A1AA] block">
                                        Manual: {job.manualJobNumber}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-3 px-3 font-mono text-[11px] text-[#71717A]">
                                    {formatDateTime(job.createdAt)}
                                  </td>
                                  <td className="py-3 px-3">
                                    {formatJobType(job.jobType) || job.jobType}
                                  </td>
                                  <td className="py-3 px-3 text-[#52525B]">
                                    {job.assignedTechnician ? (
                                      <span className="inline-flex items-center gap-1 font-medium">
                                        <User className="w-3 h-3 text-[#A1A1AA]" />
                                        {job.assignedTechnician.name}
                                      </span>
                                    ) : (
                                      <span className="text-[#A1A1AA] italic">Unassigned</span>
                                    )}
                                  </td>
                                  <td className="py-3 px-3">
                                    <StatusBadge status={job.status} />
                                  </td>
                                  <td className="py-3 px-3 text-right font-mono font-bold">
                                    {formatCurrency(jobTotal)}
                                    <span className="block text-[10px] text-[#A1A1AA] font-normal">
                                      {job.items?.length || 0} line items
                                    </span>
                                  </td>
                                  <td className="py-3 px-3 text-center">
                                    <Link
                                      href={`/jobs/${job.id}`}
                                      className="px-2.5 py-1 rounded-lg border border-[#E4E4E7] hover:bg-[#F4F4F5] text-[11px] font-semibold text-zinc-700 transition inline-block"
                                    >
                                      View Details
                                    </Link>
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

                {/* =============================================================== */}
                {/* TAB 2: FINANCIAL SUB-LEDGER & INVOICES                          */}
                {/* =============================================================== */}
                {activeTab === "ledger" && (
                  <div className="space-y-4">
                    {/* Ledger Balance Summary Card */}
                    <div className="p-4 bg-zinc-50 rounded-xl border border-zinc-200 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-6">
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">Total Invoiced (Debits)</span>
                          <span className="text-base font-black font-mono text-zinc-900">
                            {formatCurrency(customer360.stats?.totalDebits || 0)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">Total Payments (Credits)</span>
                          <span className="text-base font-black font-mono text-emerald-700">
                            {formatCurrency(customer360.stats?.totalCredits || 0)}
                          </span>
                        </div>
                        <div>
                          <span className="text-[10px] uppercase font-bold text-zinc-500 block">Net Balance Due</span>
                          <span className={cn(
                            "text-base font-black font-mono",
                            (customer360.stats?.ledgerBalance || 0) > 0 ? "text-amber-700" : "text-emerald-700"
                          )}>
                            {formatCurrency(customer360.stats?.ledgerBalance || 0)}
                          </span>
                        </div>
                      </div>

                      {canPostLedger ? (
                      <button
                        type="button"
                        onClick={() => setIsAddLedgerOpen(true)}
                        className="px-3.5 py-1.5 rounded-xl bg-[#0D7A5F] hover:bg-[#0A624C] text-white font-bold text-xs flex items-center gap-1.5 shadow-xs transition"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Entry / Payment</span>
                      </button>
                      ) : (
                        <span className="text-[11px] text-[#71717A] italic">
                          Posting entries needs the accounts.post_entries permission.
                        </span>
                      )}
                    </div>

                    {customer360.customerLedgerEntries?.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl">
                        No financial ledger entries posted for this customer yet.
                      </div>
                    ) : (
                      <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase font-mono">
                              <th className="py-2.5 px-3">Posting Date</th>
                              <th className="py-2.5 px-3">Document #</th>
                              <th className="py-2.5 px-3">Type</th>
                              <th className="py-2.5 px-3 text-right">Debit (PKR)</th>
                              <th className="py-2.5 px-3 text-right">Credit (PKR)</th>
                              <th className="py-2.5 px-3 text-right">Running Balance</th>
                              <th className="py-2.5 px-3">Notes</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                            {customer360.customerLedgerEntries.map((e: any) => (
                              <tr key={e.id} className="hover:bg-[#FAFAFA] transition">
                                <td className="py-2.5 px-3 font-mono text-[11px] text-[#71717A]">
                                  {formatDateTime(e.postingDate)}
                                </td>
                                <td className="py-2.5 px-3 font-mono font-bold text-[#18181B]">
                                  {e.documentNumber}
                                </td>
                                <td className="py-2.5 px-3">
                                  <span className={cn(
                                    "px-2 py-0.5 rounded text-[10px] font-bold uppercase",
                                    e.entryType === "payment"
                                      ? "bg-emerald-100 text-emerald-800"
                                      : e.entryType === "invoice"
                                      ? "bg-blue-100 text-blue-800"
                                      : "bg-purple-100 text-purple-800"
                                  )}>
                                    {e.entryType}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-semibold text-rose-700">
                                  {e.debit > 0 ? formatCurrency(e.debit) : "—"}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-semibold text-emerald-700">
                                  {e.credit > 0 ? formatCurrency(e.credit) : "—"}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono font-black text-zinc-900">
                                  {formatCurrency(e.runningBalance)}
                                </td>
                                <td className="py-2.5 px-3 text-[11px] text-[#71717A] max-w-xs truncate">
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

                {/* =============================================================== */}
                {/* TAB 3: FEEDBACK, QUALITY CALLS & COMPLAINTS                     */}
                {/* =============================================================== */}
                {activeTab === "complaints" && (
                  <div className="space-y-3">
                    {customer360.allFeedbackCalls?.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl">
                        No quality audit calls or complaints recorded for this customer.
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {customer360.allFeedbackCalls.map((call: any) => (
                          <div
                            key={call.id}
                            className={cn(
                              "p-4 rounded-xl border transition",
                              call.outcome === "approved"
                                ? "bg-emerald-50/40 border-emerald-200"
                                : call.outcome === "disapproved"
                                ? "bg-rose-50/40 border-rose-200"
                                : "bg-zinc-50 border-zinc-200"
                            )}
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span className={cn(
                                  "px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase",
                                  call.outcome === "approved"
                                    ? "bg-emerald-100 text-emerald-800"
                                    : call.outcome === "disapproved"
                                    ? "bg-rose-100 text-rose-800"
                                    : "bg-amber-100 text-amber-800"
                                )}>
                                  Outcome: {call.outcome}
                                </span>
                                <Link
                                  href={`/jobs/${call.jobId}`}
                                  className="text-xs font-mono font-bold text-[#0D7A5F] hover:underline"
                                >
                                  Ref Work Order: #{call.jobNumber}
                                </Link>
                              </div>

                              <span className="text-[11px] font-mono text-[#71717A]">
                                {formatDateTime(call.calledAt)}
                              </span>
                            </div>

                            <div className="mt-2 text-xs text-[#18181B] bg-white p-3 rounded-lg border border-zinc-200/80">
                              <span className="font-bold text-[#71717A] text-[10px] uppercase block mb-0.5">
                                Client Remarks / Complaint Log:
                              </span>
                              <p className="italic text-[#3F3F46] leading-relaxed">
                                &ldquo;{call.remarks || "No verbal feedback recorded."}&rdquo;
                              </p>
                            </div>

                            <div className="mt-2 flex items-center justify-between text-[11px] text-[#71717A]">
                              <span>Logged by: <strong>{call.calledBy}</strong> (Call Center Quality Desk)</span>
                              {call.followUpDate && (
                                <span className="text-amber-700 font-semibold">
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

                {/* =============================================================== */}
                {/* TAB 4: INSTALLED HVAC EQUIPMENT SERVICE HISTORY                */}
                {/* =============================================================== */}
                {activeTab === "equipment" && (
                  <div className="space-y-3">
                    {customer360.equipmentHistory?.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl">
                        No equipment units recorded on job specifications yet.
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        {customer360.equipmentHistory.map((eq: any, idx: number) => (
                          <div key={idx} className="p-3.5 bg-zinc-50 rounded-xl border border-zinc-200 text-xs space-y-1.5">
                            <div className="flex items-center justify-between">
                              <span className="font-bold text-zinc-900 text-sm">{eq.type}</span>
                              <span className="text-[10px] font-mono bg-white px-2 py-0.5 rounded border border-zinc-200 text-[#0D7A5F] font-bold">
                                Work Order #{eq.jobNumber}
                              </span>
                            </div>
                            <div className="text-[11px] text-zinc-600">
                              <p>Brand: <strong>{eq.brand || "Standard"}</strong> {eq.model && `• Model: ${eq.model}`}</p>
                              {eq.quantity && <p>Units: <strong>{eq.quantity}</strong></p>}
                              {eq.total && <p>Serviced Charge: <strong>{formatCurrency(eq.total)}</strong></p>}
                            </div>
                            <div className="pt-1 border-t border-zinc-200 text-[10px] text-zinc-500 flex items-center justify-between">
                              <span>Tech: {eq.technicianName || "Field Team"}</span>
                              <span>Date: {formatDateTime(eq.serviceDate)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* =============================================================== */}
                {/* TAB 5: COMMERCIAL PROJECTS & BOQS                               */}
                {/* =============================================================== */}
                {activeTab === "projects" && (
                  <div className="space-y-3">
                    {customer360.projects?.length === 0 ? (
                      <div className="p-8 text-center text-xs text-[#71717A] border border-dashed rounded-xl space-y-3">
                        <p>No long-term contracts or commercial HVAC projects linked to this customer.</p>
                        {canLogInquiry && (
                          <Link href={`/projects/overview?newInquiry=1&customerId=${customer360.id}`} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D7A5F] text-white text-xs font-semibold hover:bg-[#0A624C] transition">
                            <Plus className="w-3.5 h-3.5" /> Log Project Inquiry
                          </Link>
                        )}
                      </div>
                    ) : (
                      <div className="border border-[#E4E4E7] rounded-xl overflow-hidden shadow-2xs">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead>
                            <tr className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                              <th className="py-2.5 px-3">Project Title</th>
                              <th className="py-2.5 px-3">Code</th>
                              <th className="py-2.5 px-3">Stage</th>
                              <th className="py-2.5 px-3">Site</th>
                              <th className="py-2.5 px-3">Survey</th>
                              <th className="py-2.5 px-3 text-right">Contract Value</th>
                              <th className="py-2.5 px-3 text-center">Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                            {customer360.projects.map((p: any) => (
                              <tr key={p.id} className="hover:bg-[#FAFAFA] transition">
                                <td className="py-3 px-3 font-bold text-zinc-900">
                                  <Link href={`/projects/flow?project=${p.id}`} className="hover:text-[#0D7A5F] hover:underline">{p.name}</Link>
                                </td>
                                <td className="py-3 px-3 font-mono text-[11px] text-zinc-500">{p.projectNumber || p.code || "—"}</td>
                                <td className="py-3 px-3 text-zinc-700">{p.stage || "—"}</td>
                                <td className="py-3 px-3 text-zinc-700">{p.siteAddress || "—"}</td>
                                <td className="py-3 px-3 text-zinc-700">{p.surveyDate ? new Date(p.surveyDate).toLocaleDateString("en-GB") : "—"}</td>
                                <td className="py-3 px-3 text-right font-mono font-bold">
                                  {p.stage === "inquiry" ? "—" : formatCurrency(p.contractValue || 0)}
                                </td>
                                <td className="py-3 px-3 text-center">
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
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
          <div className="bg-white rounded-2xl max-w-md w-full p-5 space-y-4 shadow-2xl border border-zinc-200">
            <div className="flex items-center justify-between pb-2 border-b border-zinc-100">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-emerald-50 text-[#0D7A5F] flex items-center justify-center">
                  <CreditCard className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-zinc-900">Post Ledger Entry</h3>
                  <p className="text-[10px] text-zinc-500">Record customer payment, receipt, or balance adjustment</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAddLedgerOpen(false)}
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handlePostLedgerEntry} className="space-y-3.5">
              <div>
                <label className="text-xs font-semibold text-zinc-800 block mb-1">
                  Entry Type *
                </label>
                <select
                  value={ledgerEntryType}
                  onChange={(e: any) => setLedgerEntryType(e.target.value)}
                  className="w-full p-2.5 rounded-xl border border-zinc-200 text-xs bg-zinc-50 focus:bg-white focus:border-[#0D7A5F] outline-none"
                >
                  <option value="payment">Payment Received (Credit Client)</option>
                  <option value="invoice">Manual Invoice / Bill (Debit Client)</option>
                  <option value="credit_note">Credit Note / Rebate (Credit Client)</option>
                </select>
              </div>

              {ledgerEntryType === "payment" && (
                <div>
                  <label className="text-xs font-semibold text-zinc-800 block mb-1">
                    Received Into (Cash / Bank Account)
                  </label>
                  <select
                    value={ledgerReceivingAccount}
                    onChange={(e) => setLedgerReceivingAccount(e.target.value)}
                    className="w-full p-2.5 rounded-xl border border-zinc-200 text-xs bg-zinc-50 focus:bg-white focus:border-[#0D7A5F] outline-none"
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
                <label className="text-xs font-semibold text-zinc-800 block mb-1">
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
                  className="w-full p-2.5 rounded-xl border border-zinc-200 text-xs font-mono font-bold focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-zinc-800 block mb-1">
                  Document Number (Optional)
                </label>
                <input
                  type="text"
                  value={ledgerDocNumber}
                  onChange={(e) => setLedgerDocNumber(e.target.value)}
                  placeholder="e.g. REC-2026-9041"
                  className="w-full p-2.5 rounded-xl border border-zinc-200 text-xs font-mono focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-zinc-800 block mb-1">
                  Description / Remarks
                </label>
                <textarea
                  value={ledgerNotes}
                  onChange={(e) => setLedgerNotes(e.target.value)}
                  rows={2}
                  placeholder="e.g. Advance cash received for compressor replacement"
                  className="w-full p-2.5 rounded-xl border border-zinc-200 text-xs focus:border-[#0D7A5F] outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-zinc-100">
                <button
                  type="button"
                  onClick={() => setIsAddLedgerOpen(false)}
                  className="px-3.5 py-2 text-xs font-semibold text-zinc-600 hover:bg-zinc-100 rounded-xl"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={postingLedger}
                  className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold rounded-xl shadow-xs transition"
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
