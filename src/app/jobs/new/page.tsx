"use client";

import React, { useState, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { Dot, look, seg, segGroup } from "@/components/ui/Look";
import Link from "next/link";
import {
  Plus,
  Trash2,
  CheckCircle2,
  AlertCircle,
  X,
  User,
  Phone,
  MapPin,
  Building,
  Check,
  Search,
  Wrench,
} from "lucide-react";
import { realtimeSync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";
import { cn, formatCurrency } from "@/lib/utils";
import { presenceLine, sortPresentFirst, techPresence } from "@/lib/presenceDisplay";
import { formatPktTime } from "@/lib/pktTime";
import SearchableSelect, { SelectOption } from "@/components/ui/SearchableSelect";
import SearchableCombobox from "@/components/ui/SearchableCombobox";
import { FieldErrorText, INVALID_FIELD_CLS } from "@/components/ui/form";
import PakistanAddressAutofill from "@/components/maps/PakistanAddressAutofill";
import { pushSharedSetting } from "@/lib/sharedSettings";
import { useRole } from "@/contexts/RoleContext";

// Standard Dropdown Fallback Data
const DEFAULT_JOB_TYPES = [
  "Installation & Commissioning",
  "Emergency Repair & Breakdown",
  "Preventive Maintenance Service",
  "AC Gas Recharge & Leakage Repair",
  "Duct Cleaning & Sanitization",
  "Compressor Overhaul & Replacement",
  "System Inspection & Thermostat Audit",
  "Annual Maintenance Contract (AMC)",
];

const DEFAULT_EQUIPMENT_TYPES = [
  "Split Air Conditioner (Wall Mounted)",
  "Inverter AC (1.0 / 1.5 / 2.0 Ton)",
  "Floor Standing / Tower AC",
  "Cassette Type Air Conditioner",
  "Ducted Split System",
  "Multi-Split / VRF Outdoor & Indoor Unit",
  "Air Handling Unit (AHU) / FCU",
  "Chiller Unit (Air-Cooled / Water-Cooled)",
  "Commercial Package Unit",
  "Cold Storage / Walk-in Freezer",
];

const DEFAULT_BRANDS = [
  "Daikin",
  "O General",
  "Mitsubishi Electric",
  "Carrier",
  "Gree",
  "Haier",
  "Kenwood",
  "Orient",
  "Dawlance",
  "LG",
  "York",
  "Trane",
  "Samsung",
  "Panasonic",
  "Midea",
  "Voltas",
];

// Helper to read saved custom list from localStorage or fallback
function getSavedList(key: string, fallback: string[]): string[] {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    return fallback;
  } catch {
    return fallback;
  }
}

interface WorkRow {
  id: string;
  typeOfWork: string;
  product: string;
  brand: string;
  careOff: string;
  /** Blank until the dispatcher enters it — Qty is mandatory (must be > 0 to submit). */
  qty: number | "";
  charges: number;
  remarks: string;
}

const FIELD = "!h-10 !rounded-[10px] !border-[#DFE1E6] !bg-white !text-sm !font-normal";

export default function FastJobIntakePage() {
  const router = useRouter();
  const { hasPermission } = useRole();
  const canCreateJob = hasPermission("jobs.create_job");
  // Quick-add shared-list writes mirror lib/sharedSettings.ts permissions.
  const canQuickAddType = hasPermission("jobs.manage") || hasPermission("settings.accounting");
  const canQuickAddBrand = hasPermission("jobs.manage") || hasPermission("inventory.restock");
  const [quickAddError, setQuickAddError] = useState("");

  // Master Data
  const [customers, setCustomers] = useState<any[]>([]);
  const [technicians, setTechnicians] = useState<any[]>([]);
  const [machineSync, setMachineSync] = useState<any>(null);
  const [presentTodayOnly, setPresentTodayOnly] = useState(false);
  const [careOfParties, setCareOfParties] = useState<any[]>([]);
  const [jobTypes, setJobTypes] = useState<string[]>(DEFAULT_JOB_TYPES);
  // Services catalog from Inventory (Products flagged isService: the
  // predefined services + the AC tariff extra-material items). Their names
  // join the Type Of Work options and their rates pre-fill Charges.
  const [serviceRateByName, setServiceRateByName] = useState<Map<string, number>>(new Map());
  const [equipmentTypes, setEquipmentTypes] = useState<string[]>(DEFAULT_EQUIPMENT_TYPES);
  const [brands, setBrands] = useState<string[]>(DEFAULT_BRANDS);
  const [loading, setLoading] = useState(true);

  // Customer Fields (Rows 1 & 2)
  const [customerName, setCustomerName] = useState("");
  const [customerMobile, setCustomerMobile] = useState("");
  const [customerSecMobile, setCustomerSecMobile] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [customerLat, setCustomerLat] = useState<number>(31.5204);
  const [customerLng, setCustomerLng] = useState<number>(74.3587);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [isNewCustomer, setIsNewCustomer] = useState(false);

  // Work & Equipment Rows (Rows 3, 4, 5) - Qty starts blank and is mandatory
  const [rows, setRows] = useState<WorkRow[]>([
    {
      id: "row-1",
      typeOfWork: DEFAULT_JOB_TYPES[0],
      product: DEFAULT_EQUIPMENT_TYPES[1] || DEFAULT_EQUIPMENT_TYPES[0],
      brand: "Gree",
      careOff: "direct",
      qty: "",
      charges: 0,
      remarks: "",
    },
  ]);

  // Operational Settings (Technician & Payment)
  const [assignedTechnicianId, setAssignedTechnicianId] = useState("");
  const [paymentMode, setPaymentMode] = useState<"technician" | "office" | "foc">("technician");
  const [focReason, setFocReason] = useState("");
  const [manualJobNumber, setManualJobNumber] = useState("");

  // Modals for Quick Add (+)
  const [showAddTypeModal, setShowAddTypeModal] = useState(false);
  const [newTypeName, setNewTypeName] = useState("");
  const [activeRowIdForAddType, setActiveRowIdForAddType] = useState<string | null>(null);

  const [showAddBrandModal, setShowAddBrandModal] = useState(false);
  const [newBrandName, setNewBrandName] = useState("");
  const [activeRowIdForAddBrand, setActiveRowIdForAddBrand] = useState<string | null>(null);

  const [showAddCareOfModal, setShowAddCareOfModal] = useState(false);
  const [careOfError, setCareOfError] = useState("");
  const [careOfSaving, setCareOfSaving] = useState(false);
  const [newCareOfCompany, setNewCareOfCompany] = useState("");
  const [newCareOfPerson, setNewCareOfPerson] = useState("");
  const [newCareOfPhone, setNewCareOfPhone] = useState("");
  const [activeRowIdForAddCareOf, setActiveRowIdForAddCareOf] = useState<string | null>(null);

  // Status & Feedback
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [jobSubmitAttempted, setJobSubmitAttempted] = useState(false);

  // Scroll to (and where possible focus) a field flagged inline on submit.
  const focusJobField = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const inner = el.matches("input, select, textarea")
      ? (el as HTMLElement)
      : el.querySelector<HTMLElement>("input, select, textarea");
    window.setTimeout(() => inner?.focus({ preventScroll: true }), 250);
  };

  // Fetch Master Data on Mount. Each source is independent and
  // permission-gated (pass3-07 P3-2): one optional source failing
  // (inventory/care-of/technicians 403 or a network abort) must not
  // kill the whole intake load or spam console.error — the form
  // renders with whatever loaded, defaults for the rest.
  useEffect(() => {
    let cancelled = false;
    async function loadData() {
      setLoading(true);
      setJobTypes(getSavedList("custom_job_types", DEFAULT_JOB_TYPES));
      setEquipmentTypes(getSavedList("custom_equipment_types", DEFAULT_EQUIPMENT_TYPES));
      setBrands(getSavedList("custom_hvac_brands", DEFAULT_BRANDS));
      if (!canCreateJob) {
        setLoading(false);
        return;
      }
      const getJson = async (url: string) => {
        try {
          const res = await fetch(url);
          if (!res.ok) return null;
          return await res.json().catch(() => null);
        } catch {
          return null; // abort/network: silent, defaults apply
        }
      };
      const canRoster =
        canCreateJob || hasPermission("jobs.manage") || hasPermission("jobs.reassign_tech") ||
        hasPermission("jobs.verify") || hasPermission("jobs.dispatch");
      const [custData, techData, careOfData, invData] = await Promise.all([
        getJson("/api/customers"),
        canRoster ? getJson("/api/technicians") : Promise.resolve(null),
        getJson("/api/care-of-parties"),
        hasPermission("inventory.view_stock") || hasPermission("jobs.manage")
          ? getJson("/api/inventory")
          : Promise.resolve(null),
      ]);
      if (cancelled) return;
      if (Array.isArray(custData)) setCustomers(custData);
      else if (Array.isArray(custData?.customers)) setCustomers(custData.customers);
      if (Array.isArray(techData?.technicians)) setTechnicians(techData.technicians);
      if (techData?.machineSync) setMachineSync(techData.machineSync);
      if (Array.isArray(careOfData?.careOfParties)) setCareOfParties(careOfData.careOfParties);
      if (Array.isArray(invData)) {
        const services = invData.filter((p: any) => p && p.isService && p.name);
        if (services.length > 0) {
          setServiceRateByName(
            new Map(
              services.map((p: any) => [
                String(p.name).trim().toLowerCase(),
                Number(p.unitPrice) || 0,
              ])
            )
          );
          setJobTypes((current) => {
            const merged = [...current];
            for (const p of services) {
              const name = String(p.name).trim();
              if (name && !merged.includes(name)) merged.push(name);
            }
            return merged;
          });
        }
      }
      setLoading(false);
    }
    loadData();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canCreateJob]);

  // Customer Select Options
  const customerOptions: SelectOption[] = useMemo(() => {
    return [
      {
        value: "__NEW__",
        label: "+ Enter New Walk-in Customer",
        subLabel: "Register a brand new customer profile",
        badge: "NEW",
        badgeTone: "blue",
      },
      ...customers.map((c) => ({
        value: c.id,
        label: c.name || "Unnamed Customer",
        subLabel: `${c.phone || "No phone"}${c.secPhone ? ` / ${c.secPhone}` : ""}${c.addressText || c.address ? ` • ${c.addressText || c.address}` : ""}`,
        badge: c.accountType === "corporate" ? "Corporate" : undefined,
        badgeTone: "green" as const,
      })),
    ];
  }, [customers]);

  // Care-Of Select Options
  const careOfOptions: SelectOption[] = useMemo(() => {
    return careOfParties.map((p) => {
      const details = [p.personName, p.phone].filter(Boolean).join(" • ");
      return {
        value: p.id,
        label: details ? `${p.companyName} (${details})` : p.companyName,
        subLabel: details ? `Contact: ${details}` : undefined,
      };
    });
  }, [careOfParties]);

  // Presence (biometric machine + app) is shown for EVERY technician so
  // the assigner sees who is actually present before giving them work
  // (client ask, 2026-12-09). Present technicians sort first; the
  // "Present today" chip narrows the list. Presence never blocks an
  // assignment — a technician who has not punched in can still be chosen.
  const presentCount = useMemo(() => {
    return technicians.filter((t) => techPresence(t).present).length;
  }, [technicians]);

  // Technician Select Options — everyone listed, present first, each with
  // their presence (check-in time + Machine/App source) or "Not punched in".
  const technicianOptions: SelectOption[] = useMemo(() => {
    const pool = presentTodayOnly
      ? technicians.filter((t) => techPresence(t).present)
      : technicians;
    return [
      { value: "", label: "Unassigned (Queue in Dispatch)", badge: "Queue", badgeTone: "zinc" },
      ...sortPresentFirst(pool).map((t) => {
        const p = techPresence(t);
        const isOnJob = t.status === "On Job" || t.currentStatus === "On Job";
        const line = presenceLine(t);
        return {
          value: t.id,
          label: t.name,
          subLabel: t.phone ? `${t.phone} • ${line}` : line,
          badge: isOnJob ? "On Job" : p.present ? "Present" : p.checkedOut ? "Checked Out" : "Not Punched In",
          badgeTone: (isOnJob ? "blue" : p.present ? "green" : "zinc") as "blue" | "green" | "zinc",
        };
      }),
    ];
  }, [technicians, presentTodayOnly]);

  // Select customer from dropdown
  function handleSelectCustomer(c: any) {
    setSelectedCustomerId(c.id);
    setCustomerName(c.name || "");
    setCustomerMobile(c.phone || "");
    setCustomerSecMobile(c.secPhone || "");
    setCustomerAddress(c.addressText || c.address || "");
    if (c.lat && c.lng) {
      setCustomerLat(Number(c.lat));
      setCustomerLng(Number(c.lng));
    }
    setIsNewCustomer(false);
  }

  // Clear customer selection
  function handleClearCustomer() {
    setSelectedCustomerId(null);
    setCustomerName("");
    setCustomerMobile("");
    setCustomerSecMobile("");
    setCustomerAddress("");
    setCustomerLat(31.5204);
    setCustomerLng(74.3587);
  }

  // Row Manipulation
  function handleAddRow() {
    const newRow: WorkRow = {
      id: `row-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      typeOfWork: jobTypes[0] || DEFAULT_JOB_TYPES[0],
      product: equipmentTypes[0] || DEFAULT_EQUIPMENT_TYPES[0],
      brand: brands[0] || DEFAULT_BRANDS[0],
      careOff: rows[0]?.careOff || "direct",
      qty: "",
      charges: 0,
      remarks: "",
    };
    setRows((prev) => [...prev, newRow]);
  }

  function handleRemoveRow(id: string) {
    if (rows.length <= 1) return;
    setRows((prev) => prev.filter((r) => r.id !== id));
  }

  function handleUpdateRow(id: string, field: keyof WorkRow, value: any) {
    setRows((prev) =>
      prev.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, [field]: value };
        // Services catalog (2026-11-30): picking a catalog service (or a
        // tariff extra-material item) as the Type Of Work pre-fills its
        // catalog rate into Charges. The dispatcher can still edit the
        // charges freely — the catalog rate is a starting point, and a
        // typed custom service keeps whatever charges they enter.
        if (field === "typeOfWork" && typeof value === "string") {
          const rate = serviceRateByName.get(value.trim().toLowerCase());
          if (rate != null) next.charges = rate;
        }
        return next;
      })
    );
  }

  // Grand Total Calculation - blank Qty counts as 0 for display only (submit blocks it)
  const grandTotal = useMemo(() => {
    return rows.reduce((sum, r) => {
      const q = Math.max(0, Number(r.qty) || 0);
      const c = Math.max(0, Number(r.charges) || 0);
      return sum + q * c;
    }, 0);
  }, [rows]);

  // Handle Quick Add (+) Submissions
  async function handleSaveNewType() {
    if (!newTypeName.trim()) return;
    const trimmed = newTypeName.trim();
    setQuickAddError("");
    if (!jobTypes.includes(trimmed)) {
      const updated = [...jobTypes, trimmed];
      // The server validates jobType against the configured list, so the
      // shared-setting push must succeed before this looks saved
      // (button sweep J-11: failure was swallowed and job creation then
      // rejected the type). Keep the modal open on failure.
      try {
        await pushSharedSetting("custom_job_types", updated);
      } catch (e: any) {
        setQuickAddError(e?.message || "Could not save the new type. It needs jobs.manage or settings.accounting — ask an administrator, or pick a configured type.");
        return;
      }
      setJobTypes(updated);
      try {
        localStorage.setItem("custom_job_types", JSON.stringify(updated));
      } catch (e) {}
    }
    if (activeRowIdForAddType) {
      handleUpdateRow(activeRowIdForAddType, "typeOfWork", trimmed);
    }
    setNewTypeName("");
    setShowAddTypeModal(false);
  }

  async function handleSaveNewBrand() {
    if (!newBrandName.trim()) return;
    const trimmed = newBrandName.trim();
    setQuickAddError("");
    if (!brands.includes(trimmed)) {
      const updated = [...brands, trimmed];
      // Push to the shared setting like Type does (button sweep J-12:
      // brands were localStorage-only, invisible to everyone else).
      try {
        await pushSharedSetting("custom_hvac_brands", updated);
      } catch (e: any) {
        setQuickAddError(e?.message || "Could not save the new brand. It needs jobs.manage or inventory.restock — ask an administrator, or type the brand in the field.");
        return;
      }
      setBrands(updated);
      try {
        localStorage.setItem("custom_hvac_brands", JSON.stringify(updated));
      } catch (e) {}
    }
    if (activeRowIdForAddBrand) {
      handleUpdateRow(activeRowIdForAddBrand, "brand", trimmed);
    }
    setNewBrandName("");
    setShowAddBrandModal(false);
  }

  async function handleSaveNewCareOf() {
    if (!newCareOfCompany.trim() || careOfSaving) return;
    setCareOfSaving(true);
    setCareOfError("");
    try {
      const res = await fetch("/api/care-of-parties", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyName: newCareOfCompany.trim(),
          personName: newCareOfPerson.trim() || undefined,
          phone: newCareOfPhone.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        // Surface the server's reason and KEEP the dialog open — previously
        // the finally block closed it on any failure, so a failed create
        // looked exactly like a successful one (the partner silently
        // never existed).
        throw new Error(data?.details || data?.error || `Could not add the partner (server returned ${res.status}).`);
      }
      const party = data?.careOfParty || data?.party || data;
      if (!party?.id) {
        throw new Error("The server did not return the new partner. Please try again.");
      }
      setCareOfParties((prev) => {
        const filtered = prev.filter((p) => p.id !== party.id);
        return [party, ...filtered];
      });
      if (activeRowIdForAddCareOf) {
        handleUpdateRow(activeRowIdForAddCareOf, "careOff", party.id);
      }
      setNewCareOfCompany("");
      setNewCareOfPerson("");
      setNewCareOfPhone("");
      setShowAddCareOfModal(false);
    } catch (e: any) {
      console.error(e);
      setCareOfError(e?.message || "Could not add the partner. Please try again.");
    } finally {
      setCareOfSaving(false);
    }
  }

  // Main Form Submit Handler
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErrorMsg("");
    setJobSubmitAttempted(true);

    // Visible summary of everything missing (click audit D2: empty submit
    // only scrolled, reading as a dead button). Inline field errors below
    // still mark each field.
    const missing: string[] = [];
    if (!selectedCustomerId && !customerName.trim()) missing.push("customer name");
    if (customerMobile.replace(/\D/g, "").length !== 11) missing.push("customer mobile (11 digits)");
    if (!selectedCustomerId && !customerAddress.trim()) missing.push("customer address");
    const badQty = rows.findIndex((r) => !Number.isFinite(Number(r.qty)) || Number(r.qty) <= 0);
    if (badQty >= 0) missing.push(`qty for job item ${badQty + 1}`);
    if (missing.length > 0) {
      const summary = `Please complete: ${missing.join(", ")}.`;
      setErrorMsg(summary);
      notify.warning(summary);
      focusJobField(
        !selectedCustomerId && !customerName.trim()
          ? "job-customer-name"
          : !selectedCustomerId && !customerAddress.trim()
            ? "job-customer-address"
            : "job-customer-name"
      );
      return;
    }

    try {
      setIsSubmitting(true);

      // Qty is mandatory on every work row — validate before any customer/job creation.
      const invalidQtyRow = rows.findIndex(
        (r) => !Number.isFinite(Number(r.qty)) || Number(r.qty) <= 0
      );
      if (invalidQtyRow >= 0) {
        throw new Error(
          `Qty is required for job item ${invalidQtyRow + 1} (${rows[invalidQtyRow].typeOfWork || "Service"}). Please enter a quantity greater than zero.`
        );
      }

      const phoneDigits = customerMobile.replace(/\D/g, "");
      if (phoneDigits.length !== 11) {
        throw new Error("Customer primary mobile must be exactly 11 digits (e.g., 03001234567).");
      }
      if (customerSecMobile.trim()) {
        const secDigits = customerSecMobile.replace(/\D/g, "");
        if (secDigits.length !== 11) {
          throw new Error("Secondary mobile must be exactly 11 digits (e.g., 03001234567).");
        }
      }

      let targetCustomerId = selectedCustomerId;

      // If customer doesn't exist yet, automatically register them inline
      if (!targetCustomerId) {
        if (!customerName.trim()) {
          // Inline under the name field instead of the banner.
          focusJobField("job-customer-name");
          return;
        }
        const phoneDigits = customerMobile.replace(/\D/g, "");
        if (phoneDigits.length !== 11) {
          throw new Error("Customer primary mobile must be exactly 11 digits (e.g., 03001234567).");
        }
        if (!customerAddress.trim()) {
          // Inline under the address field instead of the banner.
          focusJobField("job-customer-address");
          return;
        }

        const createCustRes = await fetch("/api/customers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: customerName.trim(),
            phone: customerMobile.trim(),
            secPhone: customerSecMobile.trim() || undefined,
            addressText: customerAddress.trim(),
            lat: customerLat || undefined,
            lng: customerLng || undefined,
          }),
        });
        const custData = await createCustRes.json();
        if (createCustRes.status === 409) {
          const proceed = window.confirm(
            `${custData.error}\n\nDo you want to register a duplicate customer profile anyway? Click OK to proceed, or Cancel to link this job to existing customer "${custData.existingCustomer?.name}".`
          );
          if (proceed) {
            const retryRes = await fetch("/api/customers", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                name: customerName.trim(),
                phone: customerMobile.trim(),
                secPhone: customerSecMobile.trim() || undefined,
                addressText: customerAddress.trim(),
                lat: customerLat || undefined,
                lng: customerLng || undefined,
                allowDuplicatePhone: true,
              }),
            });
            const retryData = await retryRes.json();
            if (!retryRes.ok) throw new Error(retryData.error || "Failed to save customer record.");
            targetCustomerId = retryData.id;
          } else if (custData.existingCustomer?.id) {
            targetCustomerId = custData.existingCustomer.id;
            setSelectedCustomerId(custData.existingCustomer.id);
          } else {
            throw new Error(custData.error);
          }
        } else if (!createCustRes.ok) {
          throw new Error(custData.error || "Failed to save customer record.");
        } else {
          targetCustomerId = custData.id;
        }
      }

      // Consolidate Items from Rows
      const jobItems = rows.map((r) => {
        const qty = Math.max(0, Number(r.qty) || 0);
        const rate = Math.max(0, Number(r.charges) || 0);
        const prefix = [r.product, r.brand].filter(Boolean).join(" - ");
        const main = r.typeOfWork || "Service";
        const suffix = r.remarks ? ` - ${r.remarks}` : "";
        const desc = prefix ? `${prefix} - ${main}${suffix}` : `${main}${suffix}`;
        return {
          description: desc,
          quantityPlanned: qty,
          unitRate: rate,
          isProduct: false,
        };
      });

      // Care Of handling
      const firstCareOf = rows[0]?.careOff;
      const isCareOfActive = firstCareOf && firstCareOf !== "direct";
      const selectedCareOfParty = isCareOfActive ? careOfParties.find((p) => p.id === firstCareOf) : null;

      // Remarks consolidation
      const rowRemarks = rows
        .map((r, i) => {
          const parts = [];
          if (r.remarks) parts.push(r.remarks);
          return parts.length ? `Item ${i + 1}: ${parts.join(" - ")}` : "";
        })
        .filter(Boolean)
        .join(" | ");

      const primaryJobType = rows[0]?.typeOfWork || "General HVAC Service";

      // No presence check on submit: presence is shown in the picker as
      // information (client ask, 2026-12-09) and never blocks assigning.

      const payload = {
        customerId: targetCustomerId,
        jobType: primaryJobType,
        careOfPartyId: isCareOfActive ? firstCareOf : null,
        careOfCompanyName: selectedCareOfParty?.companyName || null,
        careOfPersonName: selectedCareOfParty?.personName || null,
        manualJobNumber: manualJobNumber.trim() || null,
        isFoc: paymentMode === "foc",
        focReason: paymentMode === "foc" ? focReason.trim() : undefined,
        paymentCollectionMode: paymentMode === "office" ? "office" : "technician",
        remarks: rowRemarks || `${primaryJobType} at client location`,
        assignedTechnicianId: assignedTechnicianId || null,
        technicianIds: assignedTechnicianId ? [assignedTechnicianId] : [],
        items: jobItems,
      };

      const res = await fetch("/api/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to create job");

      // Publish Realtime Dispatch Notification
      if (payload.assignedTechnicianId) {
        const assignedTech = technicians.find((t) => t.id === payload.assignedTechnicianId);
        realtimeSync.publish("JOB_ASSIGNED", {
          jobId: data.id,
          jobNumber: data.jobNumber,
          technicianId: payload.assignedTechnicianId,
          technicianName: assignedTech?.name,
          actor: "Operations Intake",
          message: `New Job #${data.jobNumber} assigned to ${assignedTech?.name || "Technician"}`,
          payload: { job: data },
        });
      }

      router.push(`/jobs/${data.id}`);
    } catch (err: any) {
      const msg = err.message || "An error occurred while creating the job.";
      setErrorMsg(msg);
      notify.error(msg);
    } finally {
      setIsSubmitting(false);
    }
  }

  const mobileDigits = customerMobile.replace(/\D/g, "");
  const isMobileTouched = customerMobile.length > 0;
  const isMobileInvalid = isMobileTouched && mobileDigits.length !== 11;
  const isMobileValid = isMobileTouched && mobileDigits.length === 11;

  // Inline errors for the new-customer fields, revealed on a submit attempt
  // (mirrors the checks handleSubmit makes before creating the customer).
  const customerNameError =
    jobSubmitAttempted && !selectedCustomerId && !customerName.trim()
      ? "Please enter customer name."
      : null;
  const customerAddressError =
    jobSubmitAttempted && !selectedCustomerId && !customerAddress.trim()
      ? "Please enter the customer address."
      : null;

  const secMobileDigits = customerSecMobile.replace(/\D/g, "");
  const isSecMobileTouched = customerSecMobile.length > 0;
  const isSecMobileInvalid = isSecMobileTouched && secMobileDigits.length !== 11;
  const isSecMobileValid = isSecMobileTouched && secMobileDigits.length === 11;

  const matchingCustomer = useMemo(() => {
    if (!mobileDigits || mobileDigits.length !== 11) return null;
    return customers.find((c) => {
      const cDigits = (c.phone || "").replace(/\D/g, "");
      const cSecDigits = (c.secPhone || "").replace(/\D/g, "");
      return cDigits.includes(mobileDigits) || cSecDigits.includes(mobileDigits);
    });
  }, [mobileDigits, customers]);

  if (!canCreateJob) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center space-y-3">
        <div className="w-12 h-12 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h3 className="text-base font-bold text-[#18181B]">New Job Access Restricted</h3>
        <p className="text-xs text-[#71717A]">
          Creating a job requires the <code className="font-mono text-rose-700 bg-rose-50 px-1 py-0.5 rounded">jobs.create_job</code> permission. Please contact your administrator.
        </p>
        <Link href="/jobs" className="inline-block px-4 py-2 bg-[#0D7A5F] text-white rounded-lg text-xs font-bold hover:bg-emerald-700 transition">
          Return to Work Orders
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[13px] text-[#63636B]"><Link href="/jobs" className="hover:text-[#0B6B53] hover:underline">Jobs</Link> / New</p>
          <h1 className="text-xl font-semibold tracking-tight text-[#18181B]">Fast Job Intake</h1>
        </div>
        <Link href="/jobs" className={look.btn}><X className="h-4 w-4" /> Cancel & Close</Link>
      </div>

      <div>
        {errorMsg && (
          <div role="alert" className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <form noValidate onSubmit={handleSubmit} className="space-y-4">
          <section className={cn(look.panel, "space-y-4 px-5 py-4")}>
          <h2 className="flex items-center gap-2 text-[15px] font-semibold text-[#18181B]"><User className="h-4 w-4 text-[#0D7A5F]" aria-hidden /> Customer & place</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Customer Searchable Dropdown or Custom Input */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[13px] font-medium text-[#3F3F46] flex items-center gap-1.5">
                  Customer <span className="text-red-500">*</span>
                  {selectedCustomerId ? (
                    <span className="text-xs font-medium text-[#0A624C] bg-[#E3F4EE] px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                      <Check className="w-2.5 h-2.5" />
                      Saved
                    </span>
                  ) : isNewCustomer ? (
                    <span className="text-xs font-medium text-[#1F56C4] bg-[#E6EDFD] px-2 py-0.5 rounded-full">
                      New Walk-in
                    </span>
                  ) : null}
                </label>

                {isNewCustomer ? (
                  <button
                    type="button"
                    onClick={() => {
                      setIsNewCustomer(false);
                      handleClearCustomer();
                    }}
                    className="text-[13px] font-medium text-[#0B6B53] hover:underline flex items-center gap-1 transition"
                  >
                    <Search className="w-3 h-3" />
                    Pick a saved customer
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    {selectedCustomerId && (
                      <button
                        type="button"
                        onClick={handleClearCustomer}
                        className="text-[13px] font-medium text-[#B01E42] hover:underline"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setIsNewCustomer(true);
                        handleClearCustomer();
                      }}
                      className="text-[13px] font-medium text-[#0B6B53] hover:underline flex items-center gap-1 transition"
                    >
                      <Plus className="w-3 h-3" />
                      New Customer
                    </button>
                  </div>
                )}
              </div>

              {isNewCustomer ? (
                <div data-field-invalid={customerNameError ? "true" : undefined}>
                  <input
                    id="job-customer-name"
                    type="text"
                    value={customerName}
                    onChange={(e) => setCustomerName(e.target.value)}
                    placeholder="Enter full customer name..."
                    className={cn(
                      "w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] transition",
                      customerNameError && INVALID_FIELD_CLS
                    )}
                  />
                  {customerNameError && (
                    <FieldErrorText>{customerNameError}</FieldErrorText>
                  )}
                </div>
              ) : (
                <SearchableSelect
                  value={selectedCustomerId || ""}
                  onChange={(val) => {
                    if (val === "__NEW__") {
                      setIsNewCustomer(true);
                      handleClearCustomer();
                      return;
                    }
                    const found = customers.find((c) => c.id === val);
                    if (found) {
                      handleSelectCustomer(found);
                    } else {
                      handleClearCustomer();
                    }
                  }}
                  options={customerOptions}
                  placeholder="Search customer by name, mobile, address..."
                  searchPlaceholder="Type name or phone to search..."
                  clearable={true}
                  className="h-10 rounded-[10px] border-[#DFE1E6] bg-white text-sm"
                />
              )}
            </div>

            {/* Mobile (Primary) */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[13px] font-medium text-[#3F3F46]">
                  Mobile <span className="text-red-500">*</span>
                </label>
                {isMobileTouched && (
                  <span
                    className={cn(
                      "text-xs font-medium tabular-nums px-2 py-0.5 rounded-full",
                      mobileDigits.length === 11
                        ? "text-emerald-700 bg-emerald-50 border border-emerald-200"
                        : "text-rose-700 bg-rose-50 border border-rose-200"
                    )}
                  >
                    {mobileDigits.length}/11 digits
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type="tel"
                  maxLength={11}
                  value={customerMobile}
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/\D/g, "").slice(0, 11);
                    setCustomerMobile(cleaned);
                    if (selectedCustomerId) setSelectedCustomerId(null);
                  }}
                  placeholder="Mobile (e.g. 03001234567)"
                  className={cn(
                    "w-full h-10 px-3 pr-9 bg-white border rounded-[10px] text-sm tabular-nums placeholder:text-[#71717A] focus:outline-none transition",
                    isMobileInvalid
                      ? "border-rose-400 bg-rose-50/20 text-rose-900 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : isMobileValid
                      ? "border-emerald-400 bg-emerald-50/20 text-slate-900 focus:ring-1 focus:ring-emerald-600 focus:border-emerald-600"
                      : "border-[#DFE1E6] text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F]"
                  )}
                />
                {isMobileValid && (
                  <Check className="w-4 h-4 text-emerald-600 absolute right-3 top-3 pointer-events-none" />
                )}
                {isMobileInvalid && (
                  <AlertCircle className="w-4 h-4 text-rose-500 absolute right-3 top-3 pointer-events-none" />
                )}
              </div>
              {isMobileInvalid && (
                <p className="text-[13px] text-[#B01E42] mt-1 flex items-center gap-1 animate-in fade-in">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-500" />
                  <span>
                    {mobileDigits.length < 11
                      ? `Mobile number must be 11 digits (missing ${11 - mobileDigits.length} digit${11 - mobileDigits.length === 1 ? "" : "s"})`
                      : "Mobile number must be exactly 11 digits"}
                  </span>
                </p>
              )}
              {matchingCustomer && selectedCustomerId !== matchingCustomer.id && (
                <div className="mt-1.5 p-2 bg-amber-50 border border-amber-300 rounded-lg text-xs text-amber-900 flex items-center justify-between animate-in fade-in">
                  <div className="flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>
                      Existing customer found: <strong>{matchingCustomer.name}</strong> ({matchingCustomer.phone})
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSelectCustomer(matchingCustomer)}
                    className="text-[13px] font-medium text-amber-900 underline hover:text-black shrink-0 ml-2"
                  >
                    Select Existing
                  </button>
                </div>
              )}
            </div>

            {/* Secondary Mobile No */}
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-[13px] font-medium text-[#3F3F46]">
                  Secondary mobile
                </label>
                {isSecMobileTouched && (
                  <span
                    className={cn(
                      "text-xs font-medium tabular-nums px-2 py-0.5 rounded-full",
                      secMobileDigits.length === 11
                        ? "text-emerald-700 bg-emerald-50 border border-emerald-200"
                        : "text-rose-700 bg-rose-50 border border-rose-200"
                    )}
                  >
                    {secMobileDigits.length}/11 digits
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type="tel"
                  maxLength={11}
                  value={customerSecMobile}
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/\D/g, "").slice(0, 11);
                    setCustomerSecMobile(cleaned);
                  }}
                  placeholder="Optional"
                  className={cn(
                    "w-full h-10 px-3 pr-9 bg-white border rounded-[10px] text-sm tabular-nums placeholder:text-[#71717A] focus:outline-none transition",
                    isSecMobileInvalid
                      ? "border-rose-400 bg-rose-50/20 text-rose-900 focus:ring-1 focus:ring-rose-500 focus:border-rose-500"
                      : isSecMobileValid
                      ? "border-emerald-400 bg-emerald-50/20 text-slate-900 focus:ring-1 focus:ring-emerald-600 focus:border-emerald-600"
                      : "border-[#DFE1E6] text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F]"
                  )}
                />
                {isSecMobileValid && (
                  <Check className="w-4 h-4 text-emerald-600 absolute right-3 top-3 pointer-events-none" />
                )}
                {isSecMobileInvalid && (
                  <AlertCircle className="w-4 h-4 text-rose-500 absolute right-3 top-3 pointer-events-none" />
                )}
              </div>
              {isSecMobileInvalid && (
                <p className="text-[13px] text-[#B01E42] mt-1 flex items-center gap-1 animate-in fade-in">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-500" />
                  <span>
                    {secMobileDigits.length < 11
                      ? `Secondary mobile must be 11 digits (missing ${11 - secMobileDigits.length} digit${11 - secMobileDigits.length === 1 ? "" : "s"})`
                      : "Secondary mobile must be exactly 11 digits"}
                  </span>
                </p>
              )}
            </div>
          </div>

          {/* ROW 2: Address (Mapbox Autofill & GPS Pinpoint)                          */}
          <div
            id="job-customer-address"
            data-field-invalid={customerAddressError ? "true" : undefined}
          >
            <PakistanAddressAutofill
              value={customerAddress}
              lat={customerLat}
              lng={customerLng}
              onChange={(newAddress, newLat, newLng) => {
                setCustomerAddress(newAddress);
                if (newLat && newLng) {
                  setCustomerLat(newLat);
                  setCustomerLng(newLng);
                }
              }}
              label="Address"
              placeholder="Search address, e.g. DHA Phase 5 or Model Town"
              required={true}
              showMapPicker={true}
              cityBias="lahore"
            />
            {customerAddressError && (
              <FieldErrorText>{customerAddressError}</FieldErrorText>
            )}
          </div>

          </section>

          {rows.map((row, index) => {
            const rowTotal = Math.max(0, Number(row.qty) || 0) * Math.max(0, Number(row.charges) || 0);
            return (
              <section key={row.id} className={cn(look.panel, "px-5 py-4")}>
                <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-[15px] font-semibold text-[#18181B]">
                    <Wrench className="h-4 w-4 text-[#0D7A5F]" aria-hidden /> {rows.length > 1 ? `Work item ${index + 1}` : "Work"}
                  </h2>
                  <div className="flex items-center gap-2">
                    <div className={segGroup} role="group" aria-label="Who the job comes from">
                      <button type="button" aria-pressed={row.careOff === "direct"} onClick={() => handleUpdateRow(row.id, "careOff", "direct")} className={seg(row.careOff === "direct")}>Direct / Cash</button>
                      <button
                        type="button"
                        aria-pressed={row.careOff !== "direct"}
                        onClick={() => {
                          const defaultParty = careOfParties[0]?.id || "corporate";
                          handleUpdateRow(row.id, "careOff", defaultParty);
                        }}
                        className={seg(row.careOff !== "direct")}
                      >
                        Care-Of
                      </button>
                    </div>
                    {rows.length > 1 && (
                      <button type="button" onClick={() => handleRemoveRow(row.id)} className={cn(look.icon, "hover:text-[#B01E42]")} aria-label={`Remove work item ${index + 1}`} title="Remove this item">
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-3">
                  <div>
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Type of work <span className="text-[#B01E42]">*</span></label>
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <SearchableCombobox value={row.typeOfWork} onChange={(val) => handleUpdateRow(row.id, "typeOfWork", val)} options={jobTypes} placeholder="Select or type work..." allowCustom={true} inputClassName={FIELD} />
                      </div>
                      {canQuickAddType && (
                        <button type="button" onClick={() => { setQuickAddError(""); setActiveRowIdForAddType(row.id); setShowAddTypeModal(true); }} className={cn(look.icon, "h-10 w-10")} title="Add new Type of Work" aria-label="Add new Type of Work">
                          <Plus className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div>
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Product</label>
                    <SearchableCombobox value={row.product} onChange={(val) => handleUpdateRow(row.id, "product", val)} options={equipmentTypes} placeholder="Select or type equipment..." allowCustom={true} inputClassName={FIELD} />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Brand</label>
                    <div className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <SearchableCombobox value={row.brand} onChange={(val) => handleUpdateRow(row.id, "brand", val)} options={brands} placeholder="Select or type brand..." allowCustom={true} inputClassName={FIELD} />
                      </div>
                      {canQuickAddBrand && (
                        <button type="button" onClick={() => { setQuickAddError(""); setActiveRowIdForAddBrand(row.id); setShowAddBrandModal(true); }} className={cn(look.icon, "h-10 w-10")} title="Add new Brand" aria-label="Add new Brand">
                          <Plus className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {row.careOff !== "direct" && (
                  <div className="mt-4 grid items-start gap-4 md:grid-cols-3">
                    <div className="min-w-0 md:col-span-2">
                      <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Care-Of partner <span className="text-[#B01E42]">*</span></label>
                      <div className="flex items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <SearchableSelect value={row.careOff} onChange={(val) => handleUpdateRow(row.id, "careOff", val)} options={careOfOptions} placeholder="Select Care-Of Partner..." searchPlaceholder="Search company, contact person, or phone..." className="h-10 rounded-[10px] border-[#DFE1E6] bg-white text-sm" />
                        </div>
                        <button
                          type="button"
                              onClick={() => {
                                setNewCareOfCompany("");
                                setNewCareOfPerson("");
                                setNewCareOfPhone("");
                                setCareOfError("");
                                setActiveRowIdForAddCareOf(row.id);
                                setShowAddCareOfModal(true);
                              }}
                          className={cn(look.btn, "h-10")}
                          title="Add new Care-Of partner"
                        >
                          <Plus className="h-4 w-4" /> Add New
                        </button>
                      </div>
                      {(() => {
                        const party = careOfParties.find((p) => p.id === row.careOff);
                        if (!party) return null;
                        const person = party.personName?.trim();
                        const phone = party.phone?.trim();
                        return (
                          <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-[#52525B]">
                            <span className="inline-flex items-center gap-1.5"><User className="h-3.5 w-3.5" aria-hidden /> {person || "Contact not set"}</span>
                            <span className="inline-flex items-center gap-1.5">
                              <Phone className="h-3.5 w-3.5" aria-hidden />
                              {phone ? <a href={`tel:${party.phone}`} className={look.link}>{party.phone}</a> : "Phone not set"}
                            </span>
                            {(!person || !phone) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setNewCareOfCompany(party.companyName);
                                  setNewCareOfPerson(party.personName || "");
                                  setNewCareOfPhone(party.phone || "");
                                  setCareOfError("");
                                  setActiveRowIdForAddCareOf(row.id);
                                  setShowAddCareOfModal(true);
                                }}
                                className={look.link}
                              >
                                Add Contact Info
                              </button>
                            )}
                          </p>
                        );
                      })()}
                    </div>
                    {/* The partner's own job number, typed in by staff. */}
                    <div>
                      <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">External job number</label>
                      <input type="text" placeholder="e.g. APX-9981" value={manualJobNumber} onChange={(e) => setManualJobNumber(e.target.value)} className={look.input} />
                    </div>
                  </div>
                )}

                <div className="mt-4 grid gap-4 sm:grid-cols-2 md:grid-cols-[1fr_1fr_2fr]">
                  <div>
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Quantity <span className="text-[#B01E42]">*</span></label>
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      required
                      placeholder="Qty"
                      value={row.qty}
                      onChange={(e) => handleUpdateRow(row.id, "qty", e.target.value === "" ? "" : Math.max(0, parseFloat(e.target.value) || 0))}
                      className={cn(look.input, "tabular-nums", jobSubmitAttempted && (!Number.isFinite(Number(row.qty)) || Number(row.qty) <= 0) && INVALID_FIELD_CLS)}
                    />
                  </div>
                  <div>
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Charges (PKR)</label>
                    <input
                      type="number"
                      min="0"
                      value={row.charges}
                      onChange={(e) => handleUpdateRow(row.id, "charges", Math.max(0, parseFloat(e.target.value) || 0))}
                      placeholder="Charges in PKR"
                      className={cn(look.input, "tabular-nums")}
                    />
                  </div>
                  <div className="sm:col-span-2 md:col-span-1">
                    <label className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Remarks</label>
                    <textarea rows={1} value={row.remarks} onChange={(e) => handleUpdateRow(row.id, "remarks", e.target.value)} placeholder="Site instructions, access notes, unit details..." className={cn(look.input, "block min-h-10 resize-y py-[9px] leading-5")} />
                  </div>
                </div>
                {rows.length > 1 && <p className="mt-3 text-right text-[13px] text-[#52525B]">Item total <span className="font-semibold tabular-nums text-[#18181B]">{formatCurrency(rowTotal)}</span></p>}
              </section>
            );
          })}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <button type="button" onClick={handleAddRow} className={look.btn}><Plus className="h-4 w-4" /> Add Row</button>
            <p className="flex items-baseline gap-2 text-[13px] text-[#52525B]">Total <span className="text-xl font-semibold tabular-nums text-[#18181B]">{formatCurrency(grandTotal)}</span></p>
          </div>

          <section className={cn(look.panel, "flex flex-col gap-5 px-5 py-4 lg:flex-row lg:items-start lg:justify-between")}>
            <div className="flex flex-wrap items-start gap-x-6 gap-y-4">
              <div className="w-full sm:w-72">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-[13px] font-medium text-[#3F3F46]">Assign technician</label>
                  <Dot tone="green">{presentCount} checked in</Dot>
                </div>
                <SearchableSelect value={assignedTechnicianId} onChange={(val) => setAssignedTechnicianId(val)} options={technicianOptions} placeholder="Unassigned (Queue in Dispatch)" searchPlaceholder="Search technician..." clearable={true} className="h-10 rounded-[10px] border-[#DFE1E6] bg-white text-sm" />
                <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[13px] text-[#3F3F46]">
                  <input type="checkbox" checked={presentTodayOnly} onChange={() => setPresentTodayOnly((v) => !v)} className="h-4 w-4 accent-[#0D7A5F]" /> Present today only
                </label>
                {machineSync?.lastIngestAt && <p className="mt-1 text-[13px] text-[#63636B]">Machine attendance last synced {formatPktTime(machineSync.lastIngestAt)}</p>}
              </div>
              <div>
                <span className="mb-1.5 block text-[13px] font-medium text-[#3F3F46]">Payment collection</span>
                <div className={segGroup} role="group" aria-label="Payment collection">
                  <button type="button" aria-pressed={paymentMode === "technician"} onClick={() => setPaymentMode("technician")} className={seg(paymentMode === "technician")}>Tech Collects</button>
                  <button type="button" aria-pressed={paymentMode === "office"} onClick={() => setPaymentMode("office")} className={seg(paymentMode === "office")}>Office Billed</button>
                  <button type="button" aria-pressed={paymentMode === "foc"} onClick={() => setPaymentMode("foc")} className={seg(paymentMode === "foc")} title="Free of charge">FOC</button>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 lg:pt-[26px]">
              <Link href="/jobs" className={cn(look.btn, "h-10")}>Cancel</Link>
              <button type="submit" disabled={isSubmitting} className={cn(look.primary, "h-10 px-5")}>{isSubmitting ? "Saving & Dispatching..." : "Save & Dispatch Job"}</button>
            </div>
          </section>
        </form>
      </div>

      {/* QUICK ADD MODALS (+) */}
      {/* 1. Add Type of Work Modal */}
      {showAddTypeModal && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 space-y-4 shadow-xl border border-[#E9EAEE]">
            <div className="flex items-center justify-between pb-1">
              <h3 className="font-semibold text-[15px] text-[#18181B]">Add new type of work</h3>
              <button onClick={() => setShowAddTypeModal(false)} aria-label="Close" className="text-[#52525B] hover:text-[#18181B]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#3F3F46] mb-1">Name of the work</label>
              <input
                type="text"
                autoFocus
                value={newTypeName}
                onChange={(e) => setNewTypeName(e.target.value)}
                placeholder="e.g. PCB Board Inspection"
                className="w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
              />
            </div>
            {quickAddError && (
              <div className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{quickAddError}</div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAddTypeModal(false)}
                className="h-9 px-3 text-[13px] font-medium text-[#52525B] hover:bg-[#F1F2F5] rounded-[10px]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveNewType}
                className="h-9 px-4 text-[13px] font-semibold bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg shadow-xs"
              >
                Add & Select
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. Add Brand Modal */}
      {showAddBrandModal && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 space-y-4 shadow-xl border border-[#E9EAEE]">
            <div className="flex items-center justify-between pb-1">
              <h3 className="font-semibold text-[15px] text-[#18181B]">Add new brand</h3>
              <button onClick={() => setShowAddBrandModal(false)} aria-label="Close" className="text-[#52525B] hover:text-[#18181B]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#3F3F46] mb-1">Brand name</label>
              <input
                type="text"
                autoFocus
                value={newBrandName}
                onChange={(e) => setNewBrandName(e.target.value)}
                placeholder="e.g. Electrolux"
                className="w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
              />
            </div>
            {quickAddError && (
              <div className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{quickAddError}</div>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowAddBrandModal(false)}
                className="h-9 px-3 text-[13px] font-medium text-[#52525B] hover:bg-[#F1F2F5] rounded-[10px]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveNewBrand}
                className="h-9 px-4 text-[13px] font-semibold bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg shadow-xs"
              >
                Add & Select
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. Add Care Of Company Modal */}
      {showAddCareOfModal && (
        <div className="fixed inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 space-y-3.5 shadow-xl border border-[#E9EAEE]">
            <div className="flex items-center justify-between pb-1">
              <h3 className="font-semibold text-[15px] text-[#18181B]">Add Care-Of partner</h3>
              <button onClick={() => setShowAddCareOfModal(false)} aria-label="Close" className="text-[#52525B] hover:text-[#18181B]">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#3F3F46] mb-1">Company or partner name *</label>
              <input
                type="text"
                autoFocus
                value={newCareOfCompany}
                onChange={(e) => setNewCareOfCompany(e.target.value)}
                placeholder="e.g. Gree Corporate Care"
                className="w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#3F3F46] mb-1">Contact person (optional)</label>
              <input
                type="text"
                value={newCareOfPerson}
                onChange={(e) => setNewCareOfPerson(e.target.value)}
                placeholder="e.g. Engr. Usman"
                className="w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F]"
              />
            </div>
            <div>
              <label className="block text-[13px] font-medium text-[#3F3F46] mb-1">Phone (optional)</label>
              <input
                type="text"
                value={newCareOfPhone}
                onChange={(e) => setNewCareOfPhone(e.target.value)}
                placeholder="e.g. 03001234567"
                className="w-full h-10 px-3 bg-white border border-[#DFE1E6] rounded-[10px] text-sm text-[#18181B] placeholder:text-[#71717A] focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] font-mono"
              />
            </div>
            {careOfError && (
              <div className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {careOfError}
              </div>
            )}
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowAddCareOfModal(false)}
                className="h-9 px-3 text-[13px] font-medium text-[#52525B] hover:bg-[#F1F2F5] rounded-[10px]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveNewCareOf}
                disabled={careOfSaving}
                className="h-9 px-4 text-[13px] font-semibold bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-60 text-white rounded-lg shadow-xs"
              >
                {careOfSaving ? "Adding..." : "Add & Select"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
