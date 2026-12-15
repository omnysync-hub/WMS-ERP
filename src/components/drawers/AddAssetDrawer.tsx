"use client";
import DateInput from "@/components/ui/DateInput";

import React, { useState } from "react";
import SideDrawer from "@/components/ui/SideDrawer";
import SearchableSelect from "@/components/ui/SearchableSelect";
import { Package, AlertCircle } from "lucide-react";
import { pktDateString } from "@/lib/pktTime";

interface AddAssetDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onAssetAdded?: () => void;
}

export default function AddAssetDrawer({
  isOpen,
  onClose,
  onAssetAdded,
}: AddAssetDrawerProps) {
  const [tag, setTag] = useState("");
  const [name, setName] = useState("");
  const [registrationNo, setRegistrationNo] = useState("");
  const [category, setCategory] = useState("Tools & Equipment");
  const [purchaseDate, setPurchaseDate] = useState(() => pktDateString());
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tag || !name) {
      setErrorMsg("Asset tag and name are required.");
      return;
    }

    try {
      setIsSubmitting(true);
      setErrorMsg("");

      const res = await fetch("/api/hrm/assets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create",
          tag,
          name,
          category,
          purchaseDate,
          registrationNo: registrationNo.trim() || undefined,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }

      onAssetAdded?.();
      setTag("");
      setName("");
      setRegistrationNo("");
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <SideDrawer
      isOpen={isOpen}
      onClose={onClose}
      title="Register Company Asset"
      subtitle="Add tools, diagnostic instruments, vehicles, or laptops into company asset registry"
      footer={
        <div className="flex items-center justify-end gap-2 w-full">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] transition rounded-lg"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="add-asset-form"
            disabled={isSubmitting}
            className="h-9 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50"
          >
            <Package className="w-3.5 h-3.5" />
            {isSubmitting ? "Registering..." : "Add to Asset Registry"}
          </button>
        </div>
      }
    >
      <form id="add-asset-form" onSubmit={handleSubmit} className="space-y-4">
        {errorMsg && (
          <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 text-xs rounded-lg flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <div>
          <label className="block text-xs font-semibold text-[#18181B] mb-1">
            Asset Tag / Barcode Identifier *
          </label>
          <input
            type="text"
            required
            placeholder="e.g. AST-2026-009"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            className="w-full h-9 px-3 text-xs font-mono font-bold bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none uppercase"
          />
        </div>

        <div>
          <label className="block text-xs font-semibold text-[#18181B] mb-1">
            Asset Name & Model Description *
          </label>
          <input
            type="text"
            required
            placeholder="e.g. Testo 557s Digital Manifold Kit with Bluetooth"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="w-full h-9 px-3 text-xs bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none"
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Category *
            </label>
            <SearchableSelect
              value={category}
              onChange={setCategory}
              placeholder="Select Category"
              searchPlaceholder="Search category..."
              options={[
                "Tools & Equipment",
                "HVAC Testing Gauges",
                "Refrigeration Equipment",
                "Company Vehicles",
                "Laptops & Computing",
                "Field Tablets / Computing",
              ]}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Purchase Date
            </label>
            <DateInput
              
              value={purchaseDate}
              onChange={(e) => setPurchaseDate(e.target.value)}
              className="w-full h-9 px-3 text-xs font-mono bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none" />
          </div>
        </div>

        <div>
          <label className="block text-xs font-semibold text-[#18181B] mb-1">
            Registration No — bikes &amp; vehicles only
          </label>
          <input
            type="text"
            placeholder="e.g. LEA-1234"
            value={registrationNo}
            onChange={(e) => setRegistrationNo(e.target.value)}
            className="w-full h-9 px-3 text-xs font-mono font-bold bg-[#F4F4F5] border border-[#E4E4E7] rounded-lg text-[#18181B] focus:bg-white focus:border-[#0D7A5F] focus:outline-none uppercase"
          />
          <p className="text-[11px] text-[#71717A] mt-1">
            For a bike or vehicle: the technician it is assigned to gets this
            number pre-filled in the app&apos;s Bike Meter — no typing.
          </p>
        </div>
      </form>
    </SideDrawer>
  );
}
