"use client";
import { pushSharedSetting } from "@/lib/sharedSettings";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import SideDrawer from "@/components/ui/SideDrawer";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import { cn } from "@/lib/utils";
import { Empty, look, SearchBox } from "@/components/ui/Look";
import Switch from "@/components/ui/Switch";
import {
  Plus,
  CheckCircle2,
  Edit2,
  Trash2,
  Package,
} from "lucide-react";

interface StockUnit {
  id: string;
  name: string;
  status: "Active" | "Inactive";
}

const DEFAULT_UNITS: StockUnit[] = [
  {
    id: "unit-pcs",
    name: "Pieces",
    status: "Active",
  },
];

const UNWANTED_PRESET_IDS = new Set([
  "unit-cyl",
  "unit-kg",
  "unit-mtr",
  "unit-ft",
  "unit-roll",
  "unit-box",
  "unit-set",
  "unit-ltr",
]);

export default function StockUnitsPage() {
  const { hasPermission } = useRole();
  const canWrite = hasPermission("inventory.stock_units");
  const [units, setUnits] = useState<StockUnit[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; message: string; confirmLabel: string; danger?: boolean; action: () => void } | null>(null);
  const [search, setSearch] = useState("");
  const [notification, setNotification] = useState("");

  // Modal State
  const [showModal, setShowModal] = useState(false);
  const [editingUnit, setEditingUnit] = useState<StockUnit | null>(null);

  // Form State - Single simple unit input
  const [unitInput, setUnitInput] = useState("");

  useEffect(() => {
    const saved = localStorage.getItem("workman_stock_units");
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        // Filter out unwanted complex preset units
        const filtered = (parsed as any[])
          .filter((u) => !UNWANTED_PRESET_IDS.has(u.id))
          .map((u) => ({
            id: u.id,
            name: u.name || u.code || "Unit",
            status: (u.status || "Active") as "Active" | "Inactive",
          }));
        const finalUnits = filtered.length > 0 ? filtered : DEFAULT_UNITS;
        setUnits(finalUnits);
        localStorage.setItem("workman_stock_units", JSON.stringify(finalUnits));
      } catch {
        setUnits(DEFAULT_UNITS);
      }
    } else {
      setUnits(DEFAULT_UNITS);
      localStorage.setItem("workman_stock_units", JSON.stringify(DEFAULT_UNITS));
    }
  }, []);

  const saveUnits = async (newUnits: StockUnit[], successNotice?: string): Promise<boolean> => {
    if (!canWrite) {
      notify.error("You do not have permission to change stock units (needs inventory.stock_units). Nothing was saved.");
      return false;
    }
    try {
      await pushSharedSetting("workman_stock_units", newUnits);
      setUnits(newUnits);
      localStorage.setItem("workman_stock_units", JSON.stringify(newUnits));
      window.dispatchEvent(new Event("storage"));
      window.dispatchEvent(new CustomEvent("workman_stock_units_updated", { detail: newUnits }));
      if (successNotice) setNotification(successNotice);
      return true;
    } catch (err: any) {
      notify.error(err?.message || "Could not save stock units on the server. Nothing was changed.");
      return false;
    }
  };

  useEffect(() => {
    const handleSync = (e: any) => {
      try {
        const list = e?.detail;
        if (Array.isArray(list) && list.length > 0) {
          setUnits(list);
          return;
        }
        const saved = localStorage.getItem("workman_stock_units");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) {
            setUnits(parsed);
          }
        }
      } catch (err) {
        console.error("Failed syncing stock units", err);
      }
    };

    window.addEventListener("storage", handleSync as EventListener);
    window.addEventListener("workman_stock_units_updated", handleSync as EventListener);
    return () => {
      window.removeEventListener("storage", handleSync as EventListener);
      window.removeEventListener("workman_stock_units_updated", handleSync as EventListener);
    };
  }, []);

  const handleOpenAdd = () => {
    if (!canWrite) return;
    setEditingUnit(null);
    setUnitInput("");
    setShowModal(true);
  };

  const handleOpenEdit = (unit: StockUnit) => {
    if (!canWrite) return;
    setEditingUnit(unit);
    setUnitInput(unit.name);
    setShowModal(true);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUnit = unitInput.trim();
    if (!cleanUnit) {
      return notify.warning("Please enter a unit");
    }

    const formattedName = cleanUnit.charAt(0).toUpperCase() + cleanUnit.slice(1);

    if (editingUnit) {
      // Update
      const updated = units.map((u) => {
        if (u.id === editingUnit.id) {
          return {
            ...u,
            name: formattedName,
          };
        }
        return u;
      });
      void saveUnits(updated, `Stock Unit '${formattedName}' updated successfully`).then((ok) => {
        if (ok) setShowModal(false);
      });
      return;
    } else {
      // Create
      if (units.some((u) => u.name.toLowerCase() === cleanUnit.toLowerCase())) {
        return notify.warning(`A unit '${cleanUnit}' already exists`);
      }
      const newUnit: StockUnit = {
        id: `unit-${Date.now()}`,
        name: formattedName,
        status: "Active",
      };
      void saveUnits([...units, newUnit], `Stock Unit '${formattedName}' added successfully`).then((ok) => {
        if (ok) setShowModal(false);
      });
      return;
    }

  };

  const handleDeleteUnit = (unit: StockUnit) => {
    setPendingConfirm({
      title: `Remove unit '${unit.name}'?`,
      message: "It will disappear from stock-unit dropdowns for every user. Existing products keep their recorded unit.",
      confirmLabel: "Remove unit",
      danger: true,
      action: () => {
        void saveUnits(units.filter((u) => u.id !== unit.id), `Stock Unit '${unit.name}' deleted successfully`);
      },
    });
  };

  const handleToggleStatus = (id: string) => {
    const updated = units.map((u) => {
      if (u.id === id) {
        return {
          ...u,
          status: (u.status === "Active" ? "Inactive" : "Active") as "Active" | "Inactive",
        };
      }
      return u;
    });
    void saveUnits(updated);
  };

  const filteredUnits = units.filter((u) => {
    const q = search.toLowerCase();
    return !q || u.name.toLowerCase().includes(q);
  });

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <ConfirmDialog
        open={!!pendingConfirm}
        title={pendingConfirm?.title || ""}
        message={pendingConfirm?.message || ""}
        confirmLabel={pendingConfirm?.confirmLabel || "Confirm"}
        danger={!!pendingConfirm?.danger}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => { const a = pendingConfirm?.action; setPendingConfirm(null); a?.(); }}
      />
      <PageHeader
        clean
        breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Stock Units" }]}
        title="Stock Units"
        subtitle="How items are counted: pieces, feet, kg"
        actions={
          <>
            <Link href="/inventory" className={look.btn}><Package className="h-4 w-4" /> Inventory Catalog</Link>
            <button type="button" onClick={handleOpenAdd} disabled={!canWrite} title={!canWrite ? "Your role cannot change units" : undefined} className={look.primary}><Plus className="h-4 w-4" /> Add New Unit</button>
          </>
        }
      />

      {!canWrite && (
        <div className="rounded-[14px] bg-[#FDF0D5] px-4 py-3 text-sm text-[#8A5200]">
          You can look but not change. Changing units needs the stock units permission.
        </div>
      )}

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
          >
            ✕
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <SearchBox value={search} onChange={setSearch} placeholder="Search units" className="w-full sm:w-72" />
        <span className={look.sub}>{filteredUnits.length === units.length ? `${units.length} unit${units.length === 1 ? "" : "s"}` : `${filteredUnits.length} of ${units.length} units`}</span>
      </div>

      <div className={cn(look.panel, "overflow-hidden")}>
        <div className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className={look.th}>Unit</th><th className={look.th}>In use</th><th className={look.th}><span className="sr-only">Change</span></th></tr></thead>
            <tbody>
              {filteredUnits.map((u) => (
                <tr key={u.id} className={look.row}>
                  <td className={cn(look.td, "font-medium")}>{u.name}</td>
                  <td className={look.td}>
                    <span className="flex items-center gap-2.5">
                      <Switch on={u.status === "Active"} onChange={() => handleToggleStatus(u.id)} disabled={!canWrite} label={`${u.name} can be picked in forms`} />
                      <span className={u.status === "Active" ? undefined : "text-[#63636B]"}>{u.status === "Active" ? "Active" : "Off"}</span>
                    </span>
                  </td>
                  <td className={cn(look.td, "text-right")}>
                    <span className="inline-flex gap-2">
                      <button type="button" onClick={() => handleOpenEdit(u)} disabled={!canWrite} aria-label={`Rename ${u.name}`} title="Rename" className={look.icon}><Edit2 className="h-4 w-4" /></button>
                      <button type="button" onClick={() => handleDeleteUnit(u)} disabled={!canWrite} aria-label={`Delete ${u.name}`} title="Delete" className={cn(look.icon, "hover:text-[#B01E42]")}><Trash2 className="h-4 w-4" /></button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredUnits.length === 0 && <Empty title={units.length ? "No unit with that name" : "No units yet"}>{units.length ? "Try another word." : "Add the first one, such as pieces or feet."}</Empty>}
      </div>

      {/* CREATE / EDIT UNIT SIDE DRAWER */}
      <SideDrawer
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title={editingUnit ? "Edit Stock Unit" : "Add Stock Unit"}
        subtitle="Configure physical measurement unit for catalog items and jobs"
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowModal(false)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold text-[#71717A] hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!unitInput.trim()}
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white text-xs font-bold shadow-xs transition inline-flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              {editingUnit ? "Update Unit" : "Add Unit"}
            </button>
          </div>
        }
      >
        <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1.5">
              Unit Name *
            </label>
            <input
              type="text"
              required
              autoFocus
              placeholder="e.g. Pieces, Box, Packet, Meter, Roll"
              value={unitInput}
              onChange={(e) => setUnitInput(e.target.value)}
              className="w-full bg-[#FAFAFA] border border-[#D4D4D8] rounded-lg px-3.5 py-2.5 text-xs text-[#18181B] font-medium focus:ring-2 focus:ring-[#0D7A5F] focus:bg-white focus:outline-none transition shadow-2xs"
            />
            <p className="text-[11px] text-[#71717A] mt-2">
              This unit of measurement will be selectable across procurement, inventory restocks, and material allocations.
            </p>
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
