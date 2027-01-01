"use client";

import { notify } from "@/lib/notify";

import { useRole } from "@/contexts/RoleContext";
import { procurementActorHeaders } from "@/lib/procurementClient";

import React, { useState, useEffect, useRef } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import {
  FormField,
  INVALID_FIELD_CLS,
  focusFirstInvalidField,
} from "@/components/ui/form";
import SearchableSelect from "@/components/ui/SearchableSelect";
import {
  Building2,
  Landmark,
  Plus,
} from "lucide-react";
import { formatCurrency, cn } from "@/lib/utils";
import RowMenu from "@/components/ui/RowMenu";
import { Dot, Empty, Initials, look, SearchBox, Two } from "@/components/ui/Look";

interface VendorsTabProps {
  vendors: any[];
  onRefresh: () => void;
  onSelectVendorForPo?: (vendor: any) => void;
  initialAction?: string | null;
}

export default function VendorsTab({
  vendors,
  onRefresh,
  onSelectVendorForPo,
  initialAction = null,
}: VendorsTabProps) {
  const { currentRole, activeRole, hasPermission, currentPersona, activeUser } = useRole();
  const canManageVendor = hasPermission("procurement.vendor.manage");
  const canCreatePo = hasPermission("procurement.po.create");
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [selectedStatus, setSelectedStatus] = useState("all");
  const [showModal, setShowModal] = useState(false);

  useEffect(() => {
    if (initialAction === "new" && canManageVendor) {
      setShowModal(true);
    }
  }, [initialAction, canManageVendor]);
  const [editingVendor, setEditingVendor] = useState<any | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [vendorSubmitAttempted, setVendorSubmitAttempted] = useState(false);
  const [vendorTouched, setVendorTouched] = useState<Record<string, boolean>>({});
  const vendorFormRef = useRef<HTMLFormElement>(null);
  const touchVendorField = (key: string) =>
    setVendorTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  const resetVendorValidation = () => {
    setVendorSubmitAttempted(false);
    setVendorTouched({});
  };
  const showVendorError = (key: string, error: string | null) =>
    Boolean(error) && (Boolean(vendorTouched[key]) || vendorSubmitAttempted);

  // Form State
  const [vendorCode, setVendorCode] = useState("");
  const [name, setName] = useState("");
  const [contactPerson, setContactPerson] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [addressText, setAddressText] = useState("");
  const [ntnNumber, setNtnNumber] = useState("");
  const [strnNumber, setStrnNumber] = useState("");
  const [taxId, setTaxId] = useState("");
  const [paymentTerms, setPaymentTerms] = useState("Net 30");
  const [currency, setCurrency] = useState("PKR");
  const [bankName, setBankName] = useState("");
  const [bankAccountTitle, setBankAccountTitle] = useState("");
  const [bankAccountNumber, setBankAccountNumber] = useState("");
  const [category, setCategory] = useState("Spares & Raw Material");
  const [status, setStatus] = useState("Active");
  const [whtRate, setWhtRate] = useState("4.5");

  // Inline field errors — the same checks handleSubmit always made.
  const vendorNameError = !name.trim() ? "Vendor Name is required." : null;
  const vendorPhoneError =
    phone.trim() && phone.replace(/\D/g, "").length !== 11
      ? "Vendor phone number must be exactly 11 digits (e.g. 03001234567)."
      : null;

  const openCreateModal = () => {
    if (!canManageVendor) return;
    setEditingVendor(null);
    setVendorCode(`VND-${String(vendors.length + 1).padStart(4, "0")}`);
    setName("");
    setContactPerson("");
    setPhone("");
    setEmail("");
    setAddressText("");
    setNtnNumber("");
    setStrnNumber("");
    setTaxId("");
    setPaymentTerms("Net 30");
    setCurrency("PKR");
    setBankName("Meezan Bank Ltd");
    setBankAccountTitle("");
    setBankAccountNumber("");
    setCategory("Spares & Raw Material");
    setStatus("Active");
    setWhtRate("4.5");
    setFormError("");
    resetVendorValidation();
    setShowModal(true);
  };

  const openEditModal = (v: any) => {
    if (!canManageVendor) return;
    setEditingVendor(v);
    setVendorCode(v.vendorCode || "");
    setName(v.name || "");
    setContactPerson(v.contactPerson || "");
    setPhone(v.phone || "");
    setEmail(v.email || "");
    setAddressText(v.addressText || "");
    setNtnNumber(v.ntnNumber || "");
    setStrnNumber(v.strnNumber || "");
    setTaxId(v.taxId || "");
    setPaymentTerms(v.paymentTerms || "Net 30");
    setCurrency(v.currency || "PKR");
    setBankName(v.bankName || "");
    setBankAccountTitle(v.bankAccountTitle || "");
    setBankAccountNumber(v.bankAccountNumber || "");
    setCategory(v.category || "Spares & Raw Material");
    setStatus(v.status || "Active");
    setWhtRate(String(v.whtRate ?? "4.5"));
    setFormError("");
    resetVendorValidation();
    setShowModal(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    if (!canManageVendor) { notify.warning("Missing permission: procurement.vendor.manage", { title: "Permission Denied" }); return; }
    e.preventDefault();
    setVendorSubmitAttempted(true);
    if (vendorNameError || vendorPhoneError) {
      focusFirstInvalidField(vendorFormRef.current);
      return;
    }

    try {
      const payload: any = {
        name,
        vendorCode: vendorCode || undefined,
        contactPerson,
        phone,
        email,
        addressText,
        ntnNumber,
        strnNumber,
        taxId: taxId || ntnNumber,
        paymentTerms,
        currency,
        bankName,
        bankAccountTitle,
        bankAccountNumber,
        category,
        status,
        whtRate: Number(whtRate) || 0,
      };

      if (editingVendor) {
        const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

          body: JSON.stringify({
            action: "update_vendor",
            id: editingVendor.id,
            data: payload,
          }),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Failed to update vendor");
        }
      } else {
        const res = await fetch("/api/procurement", {
        method: "POST",
        headers: procurementActorHeaders(activeRole || currentRole, currentPersona?.name || activeUser?.name, activeUser?.id),

          body: JSON.stringify({
            action: "create_vendor",
            ...payload,
          }),
        });
        if (!res.ok) {
          const err = await res.json();
          throw new Error(err.error || "Failed to create vendor");
        }
      }

      setShowModal(false);
      onRefresh();
    } catch (err: any) {
      setFormError(err.message || "An error occurred");
    } finally {
      setIsSubmitting(false);
    }
  };

  const filteredVendors = vendors.filter((v) => {
    const matchCat = selectedCategory === "all" || v.category === selectedCategory;
    const matchStat = selectedStatus === "all" || v.status === selectedStatus;
    const q = search.toLowerCase();
    const matchSearch =
      !q ||
      v.name?.toLowerCase().includes(q) ||
      v.vendorCode?.toLowerCase().includes(q) ||
      v.contactPerson?.toLowerCase().includes(q) ||
      v.email?.toLowerCase().includes(q) ||
      v.ntnNumber?.toLowerCase().includes(q);
    return matchCat && matchStat && matchSearch;
  });

  const categories = [
    "Raw Material",
    "Spares & Raw Material",
    "Service",
    "Capital",
    "Consumables",
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <SearchBox value={search} onChange={setSearch} placeholder="Search vendor name, code, NTN, contact" className="min-w-[220px] flex-1" />
        <div className="w-44">
          <SearchableSelect
            value={selectedCategory}
            onChange={(val) => setSelectedCategory(val)}
            options={[{ value: "all", label: "All categories" }, ...categories.map((c) => ({ value: c, label: c }))]}
            placeholder="Category..."
          />
        </div>
        <div className="w-36">
          <SearchableSelect
            value={selectedStatus}
            onChange={(val) => setSelectedStatus(val)}
            options={[
              { value: "all", label: "All statuses" },
              { value: "Active", label: "Active" },
              { value: "Blocked", label: "Blocked" },
              { value: "Blacklisted", label: "Blacklisted" },
            ]}
            placeholder="Status..."
          />
        </div>
        {canManageVendor && <button type="button" onClick={openCreateModal} className={look.primary}><Plus className="h-4 w-4" /> Add Supplier</button>}
      </div>

      <div className={cn(look.panel, "overflow-hidden")}>
        {filteredVendors.length === 0 ? (
          <Empty icon={<Building2 />} title={vendors.length ? "No supplier matches" : "No suppliers yet"}>{vendors.length ? "Try another word, category or status." : "Add the companies you buy from."}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px]">
              <thead>
                <tr>
                  <th className={look.th}>Supplier</th>
                  <th className={look.th}>Contact</th>
                  <th className={look.th}>Tax numbers</th>
                  <th className={look.th}>Terms & bank</th>
                  <th className={cn(look.th, "text-right")}>Spend</th>
                  <th className={cn(look.th, "text-right")}>Owed</th>
                  <th className={look.th}>Status</th>
                  <th className={look.th}><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {filteredVendors.map((v) => (
                  <tr key={v.id} className={look.row}>
                    <td className={look.td}>
                      <span className="flex items-center gap-3">
                        <Initials name={v.name} />
                        <Two main={v.name} sub={[v.vendorCode || "No code", v.category].filter(Boolean).join(", ")} />
                      </span>
                    </td>
                    <td className={cn(look.td, "whitespace-nowrap")}><Two main={v.contactPerson || "\u2014"} sub={v.phone} /></td>
                    <td className={cn(look.td, "whitespace-nowrap")}><Two main={v.ntnNumber ? `NTN ${v.ntnNumber}` : "No NTN"} sub={v.strnNumber && `STRN ${v.strnNumber}`} /></td>
                    <td className={look.td}><Two main={v.paymentTerms || "Net 30"} sub={v.bankName || "No bank details"} /></td>
                    <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums")}>{formatCurrency(v.totalPoSpend || 0)}</td>
                    <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums", (v.outstandingPayable || 0) > 0 && "font-semibold text-[#8A5200]")}>{formatCurrency(v.outstandingPayable || 0)}</td>
                    <td className={look.td}><Dot tone={v.status === "Active" ? "green" : "red"}>{v.status}</Dot></td>
                    <td className={look.td}>
                      <span className="flex items-center justify-end gap-1.5">
                        {onSelectVendorForPo && canCreatePo && v.status === "Active" && <button type="button" onClick={() => onSelectVendorForPo(v)} title="Issue Purchase Order" className={look.btn}>Issue PO</button>}
                        {canManageVendor && <RowMenu label={`Actions for ${v.name}`} items={[{ label: "Edit supplier", onClick: () => openEditModal(v) }]} className="border border-[#DFE1E6]" />}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add / Edit Vendor SideDrawer */}
      <SideDrawer
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title={
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-[#0D7A5F]" />
            <span className="font-bold text-[#18181B] text-sm">
              {editingVendor ? "Edit Vendor Master" : "Register New Vendor Master"}
            </span>
          </div>
        }
        subtitle="FBR Tax Credentials, Bank Accounts & Commercial Credit Terms"
        width="max-w-2xl"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setShowModal(false)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-zinc-100 transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="vendor-form"
              disabled={isSubmitting}
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0B6851] text-xs font-bold text-white shadow-2xs transition disabled:opacity-50"
            >
              {isSubmitting
                ? "Saving..."
                : editingVendor
                ? "Update Vendor"
                : "Save Vendor Master"}
            </button>
          </div>
        }
      >
        <form id="vendor-form" ref={vendorFormRef} onSubmit={handleSubmit} noValidate className="space-y-4 pb-8 text-[#18181B]">
          
              {formError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-xs text-rose-700">
                  {formError}
                </div>
              )}

              {/* Vendor Identification */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Vendor Code (Auto)
                  </label>
                  <input
                    type="text"
                    value={vendorCode}
                    onChange={(e) => setVendorCode(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="VND-0001"
                  />
                </div>

                <FormField
                  className="sm:col-span-2"
                  label="Vendor Legal Name"
                  required
                  labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
                  error={vendorNameError}
                  showError={showVendorError("name", vendorNameError)}
                >
                  {({ invalid }) => (
                    <input
                      type="text"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      onBlur={() => touchVendorField("name")}
                      className={cn(
                        "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                        invalid && INVALID_FIELD_CLS
                      )}
                      placeholder="e.g. Pak HVAC Spares & Engineering Ltd"
                    />
                  )}
                </FormField>
              </div>

              {/* Category & Status */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Category / Type
                  </label>
                  <SearchableSelect
                    value={category}
                    onChange={(val) => setCategory(val)}
                    options={categories.map((c) => ({ value: c, label: c }))}
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Vendor Status
                  </label>
                  <SearchableSelect
                    value={status}
                    onChange={(val) => setStatus(val)}
                    options={[
                      { value: "Active", label: "Active" },
                      { value: "Blocked", label: "Blocked" },
                      { value: "Blacklisted", label: "Blacklisted" },
                    ]}
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Payment Terms
                  </label>
                  <SearchableSelect
                    value={paymentTerms}
                    onChange={(val) => setPaymentTerms(val)}
                    options={[
                      { value: "Immediate", label: "Immediate / Cash" },
                      { value: "Advance", label: "100% Advance" },
                      { value: "Net 15", label: "Net 15 Days" },
                      { value: "Net 30", label: "Net 30 Days" },
                      { value: "Net 45", label: "Net 45 Days" },
                      { value: "Net 60", label: "Net 60 Days" },
                    ]}
                  />
                </div>
              </div>

              {/* Contact Information */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Contact Person
                  </label>
                  <input
                    type="text"
                    value={contactPerson}
                    onChange={(e) => setContactPerson(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="e.g. Tariq Mehmood"
                  />
                </div>

                <FormField
                  label="Phone / Mobile"
                  labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
                  error={vendorPhoneError}
                  showError={showVendorError("phone", vendorPhoneError)}
                >
                  {({ invalid }) => (
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      onBlur={() => touchVendorField("phone")}
                      className={cn(
                        "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                        invalid && INVALID_FIELD_CLS
                      )}
                      placeholder="+92-300-1234567"
                    />
                  )}
                </FormField>

                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    Email Address
                  </label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="orders@vendor.pk"
                  />
                </div>
              </div>

              {/* Physical Address */}
              <div>
                <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                  Physical Office / Warehouse Address
                </label>
                <input
                  type="text"
                  value={addressText}
                  onChange={(e) => setAddressText(e.target.value)}
                  className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                  placeholder="Plot #, Street, Industrial Area, City"
                />
              </div>

              {/* Tax Credentials */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    NTN Number (7 digits)
                  </label>
                  <input
                    type="text"
                    value={ntnNumber}
                    onChange={(e) => setNtnNumber(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="4198234-1"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    STRN / Sales Tax ID
                  </label>
                  <input
                    type="text"
                    value={strnNumber}
                    onChange={(e) => setStrnNumber(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="1700419823418"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                    WHT Rate % (ITO Sec 153)
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    value={whtRate}
                    onChange={(e) => setWhtRate(e.target.value)}
                    className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                    placeholder="4.5"
                  />
                </div>
              </div>

              {/* Banking Information */}
              <div className="p-3 bg-[#F8FAFC] border border-[#EDEDED] rounded-xl space-y-2.5">
                <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#18181B]">
                  <Landmark className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  Bank Account & Settlement Details
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                      Bank Name
                    </label>
                    <input
                      type="text"
                      value={bankName}
                      onChange={(e) => setBankName(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2.5 py-1 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                      placeholder="e.g. Meezan Bank Ltd"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                      Account Title
                    </label>
                    <input
                      type="text"
                      value={bankAccountTitle}
                      onChange={(e) => setBankAccountTitle(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2.5 py-1 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                      placeholder="Legal Company Title"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-mono text-[#71717A] mb-0.5">
                      IBAN / Account Number
                    </label>
                    <input
                      type="text"
                      value={bankAccountNumber}
                      onChange={(e) => setBankAccountNumber(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-2.5 py-1 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
                      placeholder="PK00MEZN01020304050607"
                    />
                  </div>
                </div>
              </div>

              
        </form>
      </SideDrawer>
    </div>
  );
}