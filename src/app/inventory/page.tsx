"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import StatusBadge from "@/components/ui/StatusBadge";
import { cn, formatCurrency, formatDateTime, formatStockUnitName } from "@/lib/utils";
import SideDrawer from "@/components/ui/SideDrawer";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import {
  FormField,
  INVALID_FIELD_CLS,
  focusFirstInvalidField,
} from "@/components/ui/form";
import { ensureStockUnit } from "@/lib/stockUnits";
import { pushSharedSetting } from "@/lib/sharedSettings";
import {
  Package,
  ShoppingCart,
  FileText,
  Truck,
  Plus,
  CheckCircle2,
  AlertTriangle,
  RotateCcw,
  ArrowRight,
  TrendingDown,
  Trash2,
  Search,
  Check,
  X,
  Clock,
  Layers,
  FileSpreadsheet,
  ExternalLink,
  Eye,
  Info,
  ShieldCheck,
  Building,
  Wrench,
  ArrowRightLeft,
  Scale,
  ClipboardList,
  Pencil,
  Sparkles,
  History,
  XCircle,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  MapPin,
  Boxes,
  PackagePlus,
} from "lucide-react";
// NOTE: CreditWarehouseStockDrawer / WarehouseTransferDrawer are intentionally
// no longer imported or rendered — they presented browser-invented per-branch
// stock movements. The components remain in the codebase, unused, until real
// warehouse-level stock exists.
import { realtimeSync } from "@/lib/realtimeSync";
import { notify } from "@/lib/notify";
import { useRole } from "@/contexts/RoleContext";
import { useCompanyProfile } from "@/hooks/useCompanyProfile";

interface WarehouseBranch {
  id: string;
  name: string;
  city: string;
  type: string;
  badge: string;
  address?: string;
  incharge?: string;
  contact?: string;
  accent?: string;
  locations: string[];
  stockRatio?: number;
  customStocks?: Record<string, number>;
  itemLocations?: Record<string, string>;
  isCentral?: boolean;
}

// No invented default branches (deep audit D-04): the register starts empty
// and is server-backed (AppSetting workman_warehouse_branches). This
// placeholder only keeps the detail strip renderable before any branch is
// registered; it is never saved or presented as a real depot.
const NO_BRANCH: WarehouseBranch = {
  id: "",
  name: "No warehouse branch registered yet",
  city: "",
  type: "",
  badge: "",
  locations: [],
};

function isServiceProduct(p: any) {
  if (!p) return false;
  if (p.isService) return true;
  const s = (p.sku || "").toUpperCase();
  const u = (p.unit || "").toLowerCase();
  return (
    s.startsWith("SRV-") ||
    s.startsWith("SVC-") ||
    ["service", "visit", "job", "hr", "hour"].includes(u)
  );
}

function generateServiceSku(prods: any[] = []) {
  const existingSkus = new Set(
    prods.map((p) => (p.sku || "").toUpperCase().trim())
  );
  let maxNum = 0;
  prods.forEach((p) => {
    const sku = (p.sku || "").toUpperCase().trim();
    const match = sku.match(/^SRV-(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNum) maxNum = num;
    }
  });
  let nextNum = maxNum > 0 ? maxNum + 1 : 1;
  let candidate = `SRV-${String(nextNum).padStart(3, "0")}`;
  while (existingSkus.has(candidate)) {
    nextNum++;
    candidate = `SRV-${String(nextNum).padStart(3, "0")}`;
  }
  return candidate;
}

export default function InventoryPurchasingPage() {
  const { profile } = useCompanyProfile();
  const { currentRole, activeRole, currentPersona, activeUser, hasPermission } = useRole();
  const currentActor = `${activeUser?.name || currentPersona?.name || "Warehouse Storekeeper"} (Storekeeper)`;
  const isStorekeeper = (activeRole || currentRole) === "storekeeper";

  // Permission gates — these mirror INVENTORY_ACTION_PERMISSIONS in
  // src/app/api/inventory/route.ts exactly, so the UI never offers an action
  // the API would reject with 403. Read-only stock viewing stays available to
  // inventory.view_stock holders.
  const canRestock = hasPermission("inventory.restock");
  // Pass5 fix-C: accountant cannot create products (API mirrors this).
  const canCreateProduct = activeRole !== "accountant" && (canRestock || hasPermission("inventory.stock_units"));
  const canEditProduct = canRestock || hasPermission("inventory.stock_units");
  const canFulfillRequests =
    hasPermission("inventory.storekeeper_queue") || hasPermission("jobs.issue_stock");
  const canAcknowledgeReturns =
    hasPermission("jobs.stock_return") || hasPermission("inventory.storekeeper_queue");
  const canUseStorekeeperQueue = canFulfillRequests || canAcknowledgeReturns;
  const canTransfer = hasPermission("inventory.branch_transfers");
  const canAdjust = hasPermission("inventory.adjustments");
  const canWorkshopConsume = hasPermission("inventory.workshop_consumption");
  const canToolCrib = hasPermission("inventory.tool_crib");
  // Branch/bin register writes (shared setting workman_warehouse_branches)
  const canManageBranches = canRestock || canTransfer || hasPermission("settings.accounting");
  const canStockUnits = hasPermission("inventory.stock_units");
  const canOpeningStock = hasPermission("inventory.opening_stock");
  const canSeeCosts = hasPermission("inventory.view_costs");

  const [activeTab, setActiveTab] = useState<"stock" | "storekeeper" | "branches">("stock");

  const [products, setProducts] = useState<any[]>([]);
  const [techRequests, setTechRequests] = useState<any[]>([]);
  const [techReturns, setTechReturns] = useState<any[]>([]);
  // Storekeeper Queue confirmations: issuing stock (deduct + COGS) and
  // acknowledging a return (restock + cost reversal) are one-click-posting
  // actions, so both stage their summary here and only execute from the
  // confirmation dialog's Confirm button.
  const [fulfillConfirm, setFulfillConfirm] = useState<{
    request: any;
    product: any;
    quantity: number;
  } | null>(null);
  const [returnConfirm, setReturnConfirm] = useState<any | null>(null);
  const [isConfirmingAction, setIsConfirmingAction] = useState(false);

  // Selected product movement timeline
  const [selectedProduct, setSelectedProduct] = useState<any>(null);

  const [searchTerm, setSearchTerm] = useState("");

  // Stock Filter State & Allocations Modal
  const [stockFilter, setStockFilter] = useState<"all" | "physical" | "services" | "field" | "low">("all");
  const [activeAllocationProduct, setActiveAllocationProduct] = useState<any>(null);

  // Branches & Multi-Movement Hub State
  const [branches, setBranches] = useState<WarehouseBranch[]>([]);
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; message: string; confirmLabel: string; danger?: boolean; action: () => void } | null>(null);
  const [equipmentReturn, setEquipmentReturn] = useState<{ asset: any; notes: string } | null>(null);
  const [branchesLoaded, setBranchesLoaded] = useState(false);
  const [branchesLoadError, setBranchesLoadError] = useState("");
  const [selectedBranch, setSelectedBranch] = useState("");
  const [showBranchModal, setShowBranchModal] = useState(false);
  const [editingBranch, setEditingBranch] = useState<WarehouseBranch | null>(null);
  const [showAddLocationModal, setShowAddLocationModal] = useState(false);
  const [newLocationName, setNewLocationName] = useState("");
  const [newLocationTargetBranch, setNewLocationTargetBranch] = useState("");
  const [branchStockSearch, setBranchStockSearch] = useState("");
  const [branchStockFilter, setBranchStockFilter] = useState<"all" | "low" | "out">("all");

  // Branch form state
  const [branchFormName, setBranchFormName] = useState("");
  const [branchFormCity, setBranchFormCity] = useState("");
  const [branchFormType, setBranchFormType] = useState("Regional Depot");
  const [branchFormBadge, setBranchFormBadge] = useState("Active Depot");
  const [branchFormAddress, setBranchFormAddress] = useState("");
  const [branchFormIncharge, setBranchFormIncharge] = useState("");
  const [branchFormContact, setBranchFormContact] = useState("");
  const [branchFormLocations, setBranchFormLocations] = useState("");

  const [branchMovements, setBranchMovements] = useState<any[]>([]);
  const [stockTransfers, setStockTransfers] = useState<any[]>([]);
  // Per-transfer receive form state, keyed by transfer id.
  const [receiveForms, setReceiveForms] = useState<
    Record<string, { quantityReceived: string; closeShort: boolean; discrepancyNote: string }>
  >({});
  const [receivingTransferId, setReceivingTransferId] = useState<string | null>(null);
  const [equipmentList, setEquipmentList] = useState<any[]>([]);
  const [technicians, setTechnicians] = useState<any[]>([]);
  const [activeMovementSubTab, setActiveMovementSubTab] = useState<"stock" | "transfer" | "adjustment" | "workshop" | "equipment">("stock");
  const [isSubmittingMovement, setIsSubmittingMovement] = useState(false);

  // Transfer Form State
  const [transferProductId, setTransferProductId] = useState("");
  const [transferQty, setTransferQty] = useState("5");
  const [transferFromBranch, setTransferFromBranch] = useState("");
  const [transferToBranch, setTransferToBranch] = useState("");
  const [transferChallan, setTransferChallan] = useState("");
  const [transferNotes, setTransferNotes] = useState("");

  // Discrepancy Adjustment Form State
  const [adjustProductId, setAdjustProductId] = useState("");
  const [adjustQty, setAdjustQty] = useState("1");
  const [adjustType, setAdjustType] = useState<"increase" | "decrease">("decrease");
  const [adjustReason, setAdjustReason] = useState("Audit Physical Variance");
  const [adjustNotes, setAdjustNotes] = useState("");

  // Workshop Internal Consumption State
  const [workshopProductId, setWorkshopProductId] = useState("");
  const [workshopQty, setWorkshopQty] = useState("1");
  const [workshopBench, setWorkshopBench] = useState("Compressor Test Bench & Brazing");
  const [workshopTech, setWorkshopTech] = useState("Senior Workshop Tech");
  const [workshopNotes, setWorkshopNotes] = useState("");

  // Equipment Checkout Modal State
  const [selectedAssetForCheckout, setSelectedAssetForCheckout] = useState<any>(null);
  const [checkoutEmployeeId, setCheckoutEmployeeId] = useState("");
  const [checkoutNotes, setCheckoutNotes] = useState("Tested, calibrated & functional");



  // Add Stock & Product Creation State
  const [showAddStockModal, setShowAddStockModal] = useState(false);
  const [stockModalTab, setStockModalTab] = useState<"restock" | "new_product" | "new_service">("restock");
  const [restockProductId, setRestockProductId] = useState("");
  const [restockQuantity, setRestockQuantity] = useState("10");
  const [restockUnitCost, setRestockUnitCost] = useState("");
  const [restockSource, setRestockSource] = useState("Local Wholesale Market (Karachi/Lahore)");
  const [restockNotes, setRestockNotes] = useState("");
  // Accounts Linking: not every purchase is cash - pick Cash / Bank, or credit (Accounts Payable).
  const [restockPaidFrom, setRestockPaidFrom] = useState("");
  // "Paid From" options are loaded from the live accounts data (cashbook view,
  // falling back to the configured financial accounts) — never a frozen code
  // list. apAccountOption is the mapped Accounts Payable account used for the
  // "On credit" choice; mappingsKnown=false means the mappings view could not
  // be read (e.g. no accounts.general_ledger), so the legacy AP code is kept.
  const [paidFromAccounts, setPaidFromAccounts] = useState<{ code: string; name: string }[]>([]);
  const [apAccountOption, setApAccountOption] = useState<{ code: string; name: string } | null>(null);
  const [mappingsKnown, setMappingsKnown] = useState(false);
  const [defaultPaidFromLabel, setDefaultPaidFromLabel] = useState("Default (mapped disbursing account)");
  const [isSubmittingStock, setIsSubmittingStock] = useState(false);

  // New Physical Product State
  const [newProductSku, setNewProductSku] = useState("");
  const [newProductName, setNewProductName] = useState("");
  const [newProductUnit, setNewProductUnit] = useState("Pieces");
  const [isCustomUnit, setIsCustomUnit] = useState(false);
  const [customUnitInput, setCustomUnitInput] = useState("");
  const [configuredStockUnits, setConfiguredStockUnits] = useState<string[]>(["Pieces"]);
  const [newProductCost, setNewProductCost] = useState("");
  const [newProductPrice, setNewProductPrice] = useState("");
  const [newProductQty, setNewProductQty] = useState("10");
  const [newProductMinAlert, setNewProductMinAlert] = useState("5");
  const [productSubmitAttempted, setProductSubmitAttempted] = useState(false);
  const [productTouched, setProductTouched] = useState<Record<string, boolean>>({});
  const productFormRef = useRef<HTMLFormElement>(null);
  const touchProductField = (key: string) =>
    setProductTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  const showProductError = (key: string, error: string | null) =>
    Boolean(error) && (Boolean(productTouched[key]) || productSubmitAttempted);
  // Inline errors mirroring handleCreateProductSubmit's guard, which used
  // to fail silently.
  const productSkuError = !newProductSku ? "SKU / item code is required." : null;
  const productNameError = !newProductName ? "Product name is required." : null;
  useEffect(() => {
    setProductSubmitAttempted(false);
    setProductTouched({});
  }, [showAddStockModal, stockModalTab]);

  // Predefined Service State
  const [newServiceSku, setNewServiceSku] = useState("");
  const [newServiceName, setNewServiceName] = useState("");
  const [newServiceCost, setNewServiceCost] = useState("");
  const [newServiceNotes, setNewServiceNotes] = useState("");

  // Quick Edit Modal State (Rate / Cost / Unit update)
  const [editingProduct, setEditingProduct] = useState<any>(null);
  const [editPrice, setEditPrice] = useState("");
  const [openingStockProduct, setOpeningStockProduct] = useState<any | null>(null);
  const [openingQty, setOpeningQty] = useState("");
  const [openingUnitCost, setOpeningUnitCost] = useState("");
  const [openingNotes, setOpeningNotes] = useState("");
  const [isSavingOpening, setIsSavingOpening] = useState(false);
  const [editCost, setEditCost] = useState("");
  const [editUnit, setEditUnit] = useState("");
  const [isUpdatingProduct, setIsUpdatingProduct] = useState(false);

  const [notification, setNotification] = useState("");

  async function loadTransfers() {
    try {
      const res = await fetch("/api/inventory?view=transfers");
      const data = await res.json();
      if (Array.isArray(data)) setStockTransfers(data);
    } catch (e) {
      console.error("Failed loading stock transfers", e);
    }
  }

  async function loadData() {
    try {
      if (activeTab === "stock") {
        const res = await fetch("/api/inventory");
        const data = await res.json();
        if (Array.isArray(data)) setProducts(data);
      } else if (activeTab === "storekeeper") {
        const [reqRes, retRes] = await Promise.all([
          fetch("/api/inventory?view=requests"),
          fetch("/api/inventory?view=returns"),
        ]);
        const requests = await reqRes.json();
        const returns = await retRes.json();
        if (Array.isArray(requests)) setTechRequests(requests);
        if (Array.isArray(returns)) setTechReturns(returns);

      } else if (activeTab === "branches") {
        const [prodRes, moveRes, equipRes, techRes, trfRes] = await Promise.all([
          fetch("/api/inventory"),
          fetch("/api/inventory?view=movements"),
          fetch("/api/inventory?view=equipment"),
          fetch("/api/technicians"),
          fetch("/api/inventory?view=transfers"),
        ]);
        const pData = await prodRes.json();
        const mData = await moveRes.json();
        const eData = await equipRes.json();
        const tData = await techRes.json();
        const trfData = await trfRes.json();
        if (Array.isArray(pData)) setProducts(pData);
        if (Array.isArray(mData)) setBranchMovements(mData);
        if (Array.isArray(eData)) setEquipmentList(eData);
        if (Array.isArray(tData)) setTechnicians(tData);
        if (Array.isArray(trfData)) setStockTransfers(trfData);
      }
    } catch (e) {
      console.error("Failed loading inventory data", e);
    }
  }

  useEffect(() => {
    loadData();
  }, [activeTab]);

  // Load the restock "Paid From" options from live accounts data:
  // 1) the cashbook view's cashAccounts (the same list the Accounts module
  //    uses — configured cash/bank accounts, 11105 clearing excluded);
  // 2) fallback: the configured financial accounts from /api/accounting-config
  //    (readable by any signed-in role);
  // 3) last resort: the legacy codes, so the picker is never empty.
  // The AP ("On credit") option and the default label come from the live
  // account mappings (ap_control / stock_in_disbursing) when readable.
  useEffect(() => {
    // The mappings fetch is independent of the accounts chain below, so it
    // starts in parallel instead of waiting for the chain to settle
    // (perf round 2). Its error handling is unchanged: a failed/unreadable
    // fetch resolves to null and the legacy AP option stays.
    const mappingsPromise = (async () => {
      if (!hasPermission("accounts.financial_reports")) return null;
      try {
        const res = await fetch("/api/accounts?view=account_mappings");
        if (res.ok) {
          const data = await res.json();
          return Array.isArray(data.mappings) ? data.mappings : [];
        }
      } catch {
        /* mappings unreadable for this role — legacy AP option stays */
      }
      return null;
    })();
    (async () => {
      let accounts: { code: string; name: string }[] = [];
      try {
        if (!hasPermission("accounts.financial_reports")) throw new Error("skip cashbook");
        const res = await fetch("/api/accounts?view=cashbook");
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.cashAccounts)) {
            accounts = data.cashAccounts
              .filter((a: any) => a?.code)
              .map((a: any) => ({ code: String(a.code), name: String(a.name || a.code) }));
          }
        }
      } catch {
        /* fall through to the next source */
      }
      if (accounts.length === 0) {
        try {
          const res = await fetch("/api/accounting-config");
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.financialAccounts)) {
              const seen = new Set<string>();
              for (const fa of data.financialAccounts) {
                const code = fa?.ledgerAccount?.code;
                if (code && !seen.has(String(code))) {
                  seen.add(String(code));
                  accounts.push({ code: String(code), name: String(fa.ledgerAccount?.name || fa.name || code) });
                }
              }
            }
          }
        } catch {
          /* fall through to the legacy fallback */
        }
      }
      if (accounts.length === 0) {
        accounts = [
          { code: "11101", name: "Cash on Hand / Main Drawer" },
          { code: "11102", name: "Petty Cash" },
          { code: "11103", name: "Operating Bank Account" },
        ];
      }
      setPaidFromAccounts(accounts);

      const list = await mappingsPromise;
      if (list) {
        setMappingsKnown(true);
        const ap = list.find((m: any) => m.transactionType === "ap_control" && m.accountCode);
        if (ap) setApAccountOption({ code: String(ap.accountCode), name: String(ap.accountName || "Accounts Payable") });
        const def = list.find((m: any) => m.transactionType === "stock_in_disbursing" && m.accountCode);
        if (def) setDefaultPaidFromLabel(`Default (mapped: ${def.accountName} ${def.accountCode})`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // If the selected movement sub-tab is one this role may not use, fall back
  // to the read-only branch stock view.
  useEffect(() => {
    const allowed =
      activeMovementSubTab === "stock" ||
      (activeMovementSubTab === "transfer" && canTransfer) ||
      (activeMovementSubTab === "adjustment" && canAdjust) ||
      (activeMovementSubTab === "workshop" && canWorkshopConsume) ||
      (activeMovementSubTab === "equipment" && canToolCrib);
    if (!allowed) setActiveMovementSubTab("stock");
  }, [activeMovementSubTab, canTransfer, canAdjust, canWorkshopConsume, canToolCrib]);

  // Synchronize stock units from Settings (workman_stock_units)
  useEffect(() => {
    const syncStockUnits = (e?: any) => {
      try {
        const detailList = e?.detail;
        if (Array.isArray(detailList) && detailList.length > 0) {
          const active = detailList
            .filter((u: any) => u.status !== "Inactive")
            .map((u: any) => u.name || u.code)
            .filter(Boolean);
          if (active.length > 0) {
            setConfiguredStockUnits(active);
            setNewProductUnit((prev) => (active.includes(prev) ? prev : active[0]));
            return;
          }
        }

        const saved = localStorage.getItem("workman_stock_units");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const active = parsed
              .filter((u: any) => u.status !== "Inactive")
              .map((u: any) => u.name || u.code)
              .filter(Boolean);
            if (active.length > 0) {
              setConfiguredStockUnits(active);
              setNewProductUnit((prev) => (active.includes(prev) ? prev : active[0]));
              return;
            }
          }
        }
        setConfiguredStockUnits(["Pieces"]);
        setNewProductUnit("Pieces");
      } catch (err) {
        console.error("Failed loading stock units in inventory", err);
      }
    };

    syncStockUnits();
    window.addEventListener("storage", syncStockUnits);
    window.addEventListener("workman_stock_units_updated", syncStockUnits as EventListener);
    return () => {
      window.removeEventListener("storage", syncStockUnits);
      window.removeEventListener("workman_stock_units_updated", syncStockUnits as EventListener);
    };
  }, []);

  useEffect(() => {
    if (products.length > 0 && (!newServiceSku || newServiceSku === "SRV-")) {
      setNewServiceSku(generateServiceSku(products));
    }
  }, [products]);

  // Real-time synchronization for storekeeper requests and stock returns
  useEffect(() => {
    const unsub = realtimeSync.subscribe((evt) => {
      if (
        evt.type === "INVENTORY_REQUESTED" ||
        evt.type === "STOCK_RETURN_ACKNOWLEDGED" ||
        evt.type === "INVENTORY_FULFILLED"
      ) {
        loadData();
      }
    });
    return () => unsub();
  }, [activeTab]);

  // View product timeline
  const handleViewTimeline = async (id: string) => {
    try {
      const res = await fetch(`/api/inventory?productId=${id}`);
      const data = await res.json();
      setSelectedProduct(data);
    } catch (e) {
      console.error(e);
    }
  };

  // Storekeeper acknowledge stock return
  const handleAcknowledgeReturn = async (returnId: string) => {
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "acknowledge_return",
          stockReturnId: returnId,
          storeKeeperName: currentActor,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setNotification("Stock return physically inspected and acknowledged. Warehouse inventory restored.");
      notify.success("Stock return physically inspected and acknowledged. Warehouse inventory restored.");
      loadData();

      // Publish Real-time Sync Event
      realtimeSync.publish("STOCK_RETURN_ACKNOWLEDGED", {
        actor: currentActor,
        message: `${currentActor} physically inspected and acknowledged returned stock.`,
        payload: { returnId },
      });
    } catch (e: any) {
      notify.error(e.message);
    }
  };

  // Resolve the warehouse product a queue request refers to. The request's
  // own productId is authoritative; legacy free-text requests (productId
  // null) resolve ONLY by the exact SKU suffix in the item string or an
  // exact name match. Never a fuzzy includes() match and never a silent
  // "first product in the catalogue" fallback — that combination issued a
  // bracket against a gas request on JOB-2026-0013 (see QA round 2). When
  // nothing resolves exactly, the issue is refused and the operator is told
  // to fulfil it from the job page, where the product can be picked by eye.
  const resolveRequestProduct = (req: any) => {
    if (req?.productId) {
      return products.find((p) => p.id === req.productId) || null;
    }
    const itemStr = String(req?.item || "");
    const skuSuffix = /\(([^)]+)\)\s*$/.exec(itemStr)?.[1]?.trim();
    if (skuSuffix) {
      const bySku = products.find((p) => p.sku === skuSuffix);
      if (bySku) return bySku;
    }
    return products.find((p) => p.name === itemStr) || null;
  };

  // Stage the fulfillment for the confirmation dialog. Nothing is posted
  // until the operator confirms the exact item / quantity / job / technician
  // in the dialog.
  const handleFulfillRequestClick = (req: any) => {
    const remaining =
      Math.round((Number(req.qtyRequested) - Number(req.qtyIssued || 0)) * 1000) / 1000;
    if (!(remaining > 0)) {
      notify.error("This request has already been fully issued.");
      return;
    }
    const prod = resolveRequestProduct(req);
    if (!prod) {
      notify.error(
        `Cannot identify the warehouse product for "${req.item}". Issue it from the job page instead — nothing was deducted.`
      );
      return;
    }
    setFulfillConfirm({ request: req, product: prod, quantity: remaining });
  };


  const handleRejectRequest = async (req: any) => {
    const note = window.prompt(`Reject material request "${req.item}"? Reason (required, technician sees it):`);
    if (!note?.trim()) return;
    try {
      const res = await fetch("/api/inventory", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reject_request", requestId: req.id, note: note.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Reject failed.");
      notify.success("Material request rejected — technician notified via job history.");
      loadData();
    } catch (e: any) { notify.error(e.message); }
  };

  // Storekeeper fulfill tech inventory request (runs only from the
  // confirmation dialog's Confirm button).
  const executeFulfillRequest = async () => {
    if (!fulfillConfirm) return;
    const { request: req, product: prod, quantity: qty } = fulfillConfirm;
    try {
      setIsConfirmingAction(true);
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fulfill_request",
          requestId: req.id,
          productId: prod.id,
          quantity: qty,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setFulfillConfirm(null);
      setNotification("Inventory issued to technician. Stock deducted and COGS posted.");
      notify.success("Inventory issued to technician. Stock deducted and COGS posted.");
      loadData();

      // Publish Real-time Sync Event
      realtimeSync.publish("INVENTORY_FULFILLED", {
        actor: currentActor,
        message: `${currentActor} fulfilled request: ${qty}x ${prod.name}`,
        payload: { requestId: req.id, productId: prod.id, quantity: qty },
      });
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setIsConfirmingAction(false);
    }
  };

  // Acknowledge a stock return (runs only from its confirmation dialog).
  const executeAcknowledgeReturn = async () => {
    if (!returnConfirm) return;
    setIsConfirmingAction(true);
    try {
      await handleAcknowledgeReturn(returnConfirm.id);
      setReturnConfirm(null);
    } finally {
      setIsConfirmingAction(false);
    }
  };



  // Restock Existing Item
  const handleRestockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restockProductId) return;
    try {
      setIsSubmittingStock(true);
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_stock",
          productId: restockProductId,
          quantity: Number(restockQuantity) || 1,
          unitCost: restockUnitCost ? Number(restockUnitCost) : undefined,
          source: restockSource,
          notes: restockNotes,
          ...(restockPaidFrom ? { paidFromAccountCode: restockPaidFrom } : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setShowAddStockModal(false);
      setNotification("Stock added successfully! Warehouse inventory and financial ledgers updated.");
      notify.success("Stock added successfully! Warehouse inventory and financial ledgers updated.");
      setRestockNotes("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingStock(false);
    }
  };


  // Create New Product
  const handleCreateProductSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setProductSubmitAttempted(true);
    if (productSkuError || productNameError) {
      focusFirstInvalidField(productFormRef.current);
      return;
    }
    try {
      setIsSubmittingStock(true);
      let effectiveUnit = (isCustomUnit ? customUnitInput.trim() : newProductUnit) || configuredStockUnits[0] || "Pieces";

      // A custom unit is saved to the shared Units list on the server first, so it persists and
      // shows on the Units screen and in every dropdown. If that fails, stop and tell the user.
      if (isCustomUnit && customUnitInput.trim()) {
        try {
          effectiveUnit = await ensureStockUnit(customUnitInput);
        } catch (unitErr: any) {
          notify.error(`The new unit '${customUnitInput.trim()}' could not be saved to the Units list, so the product was not created.\n\n${unitErr?.message || "Please try again."}`);
          return;
        }
      }

      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_product",
          sku: newProductSku,
          name: newProductName,
          unit: effectiveUnit,
          costPrice: Number(newProductCost) || 0,
          unitPrice: Number(newProductPrice) || 0,
          stockQuantity: canOpeningStock ? (Number(newProductQty) || 0) : 0,
          reorderLevel: Number(newProductMinAlert) || 5,
          notes: "Initial inventory setup",
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setShowAddStockModal(false);
      setNotification(`Product "${newProductName}" (${newProductSku}) created with ${newProductQty} initial ${effectiveUnit}.`);
      notify.success(`Product "${newProductName}" (${newProductSku}) created with ${newProductQty} initial ${effectiveUnit}.`);
      setProductSubmitAttempted(false);
      setProductTouched({});
      setNewProductSku("");
      setNewProductName("");
      setNewProductCost("");
      setNewProductPrice("");
      setIsCustomUnit(false);
      setCustomUnitInput("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingStock(false);
    }
  };

  // Create Predefined Service
  const handleCreateServiceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const missing = [
      !newServiceSku.trim() ? "service code / SKU" : null,
      !newServiceName.trim() ? "service name" : null,
      newServiceCost === "" || !(Number(newServiceCost) >= 0) ? "cost (PKR)" : null,
    ].filter(Boolean);
    if (missing.length > 0) {
      return notify.warning(`Please enter: ${missing.join(", ")}.`);
    }
    try {
      setIsSubmittingStock(true);
      const cost = Number(newServiceCost) || 0;
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_product",
          itemType: "service",
          sku: newServiceSku.trim().toUpperCase(),
          name: newServiceName.trim(),
          unit: "service",
          unitPrice: cost,
          costPrice: cost,
          stockQuantity: 0,
          reorderLevel: 0,
          notes: newServiceNotes || "Predefined billable service package",
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setShowAddStockModal(false);
      setNotification(`Predefined Service "${newServiceName}" (${newServiceSku}) added to catalog!`);
      notify.success(`Predefined Service "${newServiceName}" (${newServiceSku}) added to catalog!`);
      const nextSku = generateServiceSku([...products, { sku: newServiceSku }]);
      setNewServiceSku(nextSku);
      setNewServiceName("");
      setNewServiceCost("");
      setNewServiceNotes("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingStock(false);
    }
  };

  // Set Opening Stock on an existing item (inventory.opening_stock, I-5)
  const handleSetOpeningStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openingStockProduct) return;
    const qty = Number(openingQty);
    if (!Number.isFinite(qty) || qty <= 0) { notify.warning("Enter an opening quantity greater than zero."); return; }
    try {
      setIsSavingOpening(true);
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_opening_stock",
          productId: openingStockProduct.id,
          quantity: qty,
          ...(openingUnitCost !== "" ? { unitCost: Number(openingUnitCost) } : {}),
          notes: openingNotes || undefined,
        }),
      });
      if (!res.ok) { const err = await res.json(); throw new Error(err.error); }
      setOpeningStockProduct(null);
      setOpeningQty(""); setOpeningUnitCost(""); setOpeningNotes("");
      notify.success(`Opening stock recorded for ${openingStockProduct.name}.`);
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSavingOpening(false);
    }
  };

  // Quick Update Service / Product Rate & Unit
  const handleQuickUpdateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct) return;
    try {
      setIsUpdatingProduct(true);
      const isService = isServiceProduct(editingProduct);
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_product",
          id: editingProduct.id,
          unit: isService ? (editingProduct.unit || "service") : (editUnit.trim() || undefined),
          unitPrice: Number(editPrice) || 0,
          // Cost-masked users (no inventory.view_costs, e.g. storekeeper)
          // must not overwrite cost with the masked/blank value they see.
          ...(canSeeCosts
            ? { costPrice: isService ? (Number(editPrice) || 0) : (Number(editCost) || 0) }
            : {}),
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error);
      }
      setNotification(`Updated details for "${editingProduct.name}" successfully.`);
      notify.success(`Updated details for "${editingProduct.name}" successfully.`);
      setEditingProduct(null);
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsUpdatingProduct(false);
    }
  };



  const pendingStorekeeperCount =
    // InventoryRequest statuses are stored lowercase ("pending",
    // "partially_issued", "issued"); StockReturn rows carry the API-derived
    // "Pending"/"Acknowledged". Compare case-insensitively so the badge
    // counts real open work in both lists.
    techRequests.filter((r) => ["pending", "partially_issued"].includes(String(r.status || "").toLowerCase())).length +
    techReturns.filter((r) => String(r.status || "").toLowerCase() === "pending").length;

  const physicalProducts = products.filter((p) => !isServiceProduct(p));
  const serviceProducts = products.filter((p) => isServiceProduct(p));

  const lowStockCount = physicalProducts.filter(
    (p) => p.stockQuantity <= (p.reorderLevel || 5)
  ).length;

  const totalWarehouseUnits = physicalProducts.reduce((acc, p) => acc + (p.stockQuantity || 0), 0);
  const totalStockOnJobUnits = physicalProducts.reduce((acc, p) => acc + (p.stockOnJob || 0), 0);
  const totalEnterpriseUnits = totalWarehouseUnits + totalStockOnJobUnits;
  const productsOnJobCount = physicalProducts.filter((p) => (p.stockOnJob || 0) > 0).length;

  const filteredProducts = products.filter((p) => {
    const matchesSearch =
      p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      p.sku.toLowerCase().includes(searchTerm.toLowerCase());
    if (!matchesSearch) return false;

    if (stockFilter === "physical") {
      return !isServiceProduct(p);
    }
    if (stockFilter === "services") {
      return isServiceProduct(p);
    }
    if (stockFilter === "field") {
      return !isServiceProduct(p) && (p.stockOnJob || 0) > 0;
    }
    if (stockFilter === "low") {
      return !isServiceProduct(p) && p.stockQuantity <= (p.reorderLevel || 5);
    }
    return true;
  });

  const [inventoryPage, setInventoryPage] = useState(1);
  const inventoryPageSize = 20;

  useEffect(() => {
    setInventoryPage(1);
  }, [stockFilter, searchTerm, products.length]);

  const sortedProducts = React.useMemo(() => {
    return [...filteredProducts].sort((a, b) => {
      const parseDate = (item: any) => {
        const val = item?.createdAt || item?.created_at || item?.updatedAt || item?.updated_at || item?.date;
        if (!val) return 0;
        const d = new Date(val).getTime();
        return isNaN(d) ? 0 : d;
      };
      const dateA = parseDate(a);
      const dateB = parseDate(b);
      if (dateA && dateB && dateA !== dateB) return dateB - dateA;
      return 0;
    });
  }, [filteredProducts]);

  const invTotalItems = sortedProducts.length;
  const invTotalPages = Math.max(1, Math.ceil(invTotalItems / inventoryPageSize));
  const validInvPage = Math.min(Math.max(1, inventoryPage), invTotalPages);
  const invStartIndex = (validInvPage - 1) * inventoryPageSize;
  const invEndIndex = Math.min(invStartIndex + inventoryPageSize, invTotalItems);
  const paginatedProducts = sortedProducts.slice(invStartIndex, invEndIndex);

  // Branch register: server-backed shared setting, empty until real
  // branches are registered (deep audit D-04). Legacy localStorage branches
  // are NOT migrated — they may be the old invented defaults.
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch("/api/app-settings", { cache: "no-store" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Load failed (${res.status})`);
        const saved = data?.settings?.workman_warehouse_branches;
        const list: WarehouseBranch[] = Array.isArray(saved)
          ? saved.filter((b: any) => b && typeof b.name === "string" && b.name.trim())
          : [];
        setBranches(list);
        if (list.length > 0) {
          setSelectedBranch((prev) => prev || list[0].name);
          setTransferFromBranch((prev) => prev || list[0].name);
          setTransferToBranch((prev) => prev || (list[1]?.name ?? ""));
        }
      } catch (err: any) {
        setBranchesLoadError(err?.message || "network error");
      } finally {
        setBranchesLoaded(true);
      }
    })();
  }, []);

  /** Persist to the server first; only then update UI. False = not saved. */
  const saveBranches = async (newBranches: WarehouseBranch[]): Promise<boolean> => {
    try {
      await pushSharedSetting("workman_warehouse_branches", newBranches);
    } catch (err: any) {
      notify.error(err?.message || "Could not save warehouse branches on the server.");
      return false;
    }
    setBranches(newBranches);
    try {
      localStorage.setItem("workman_warehouse_branches", JSON.stringify(newBranches));
    } catch {
      // cache only
    }
    return true;
  };

  const currentBranch = branches.find((b) => b.name === selectedBranch) || branches[0] || NO_BRANCH;

  // Interim honesty fix: the ERP tracks ONE real stock figure per product
  // (Product.stockQuantity, global). Per-branch quantities do not exist
  // server-side — the old customStocks / stockRatio derivation invented
  // them in the browser. Until warehouse-level stock is built, every
  // "branch" quantity shown is the true global total, labelled as such.
  const getProductStockInBranch = (branch: WarehouseBranch, product: any): number => {
    if (!product || isServiceProduct(product)) return 0;
    return product.stockQuantity || 0;
  };

  const getBranchTotalUnits = (branch: WarehouseBranch): number => {
    return physicalProducts.reduce((sum, p) => sum + getProductStockInBranch(branch, p), 0);
  };

  const openCreateBranchModal = () => {
    setEditingBranch(null);
    setBranchFormName("");
    setBranchFormCity("");
    setBranchFormType("Regional Depot");
    setBranchFormBadge("Active Depot");
    setBranchFormAddress("");
    setBranchFormIncharge("");
    setBranchFormContact("");
    setBranchFormLocations("Main Storage Bay, Aisle 1 - Fast Spares, Rack A");
    setShowBranchModal(true);
  };

  const openEditBranchModal = (b: WarehouseBranch) => {
    if (!b.id) return notify.warning("Register a warehouse branch first.");
    setEditingBranch(b);
    setBranchFormName(b.name);
    setBranchFormCity(b.city);
    setBranchFormType(b.type);
    setBranchFormBadge(b.badge);
    setBranchFormAddress(b.address || "");
    setBranchFormIncharge(b.incharge || "");
    setBranchFormContact(b.contact || "");
    setBranchFormLocations((b.locations || []).join(", "));
    setShowBranchModal(true);
  };

  const handleSaveBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branchFormName.trim() || !branchFormCity.trim()) {
      return notify.warning("Branch name and city/region are required.");
    }
    const parsedLocations = branchFormLocations
      .split(/[,|\n]/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (editingBranch) {
      const updated = branches.map((b) => {
        if (b.id === editingBranch.id) {
          return {
            ...b,
            name: branchFormName.trim(),
            city: branchFormCity.trim(),
            type: branchFormType,
            badge: branchFormBadge.trim() || "Active Depot",
            address: branchFormAddress.trim(),
            incharge: branchFormIncharge.trim(),
            contact: branchFormContact.trim(),
            locations: parsedLocations.length > 0 ? parsedLocations : (b.locations || ["Main Bay"]),
          };
        }
        return b;
      });
      if (!(await saveBranches(updated))) return;
      setSelectedBranch(branchFormName.trim());
      setNotification(`Warehouse branch "${branchFormName.trim()}" updated successfully.`);
      notify.success(`Warehouse branch "${branchFormName.trim()}" updated successfully.`);
    } else {
      const newBranch: WarehouseBranch = {
        id: `branch-${Date.now()}`,
        name: branchFormName.trim(),
        city: branchFormCity.trim(),
        type: branchFormType,
        badge: branchFormBadge.trim() || "Active Depot",
        address: branchFormAddress.trim(),
        incharge: branchFormIncharge.trim(),
        contact: branchFormContact.trim(),
        accent: "border-emerald-200 bg-white",
        locations: parsedLocations,
        customStocks: {},
        itemLocations: {},
      };
      const updated = [...branches, newBranch];
      if (!(await saveBranches(updated))) return;
      setSelectedBranch(newBranch.name);
      setNotification(`New warehouse branch "${newBranch.name}" created successfully.`);
      notify.success(`New warehouse branch "${newBranch.name}" created successfully.`);
    }
    setShowBranchModal(false);
  };

  const handleDeleteBranch = async (branchId: string) => {
    const target = branches.find((b) => b.id === branchId);
    if (!target) return;
    if (target.isCentral) {
      return notify.warning("The Central Distribution Hub cannot be deleted.");
    }
    setPendingConfirm({
      title: `Delete branch "${target.name}"?`,
      message: "The branch and its storage bins are removed from the server register for every user. Company-wide stock totals do not change.",
      confirmLabel: "Delete branch",
      danger: true,
      action: async () => {
        const updated = branches.filter((b) => b.id !== branchId);
        if (!(await saveBranches(updated))) return;
        if (selectedBranch === target.name) setSelectedBranch(updated[0]?.name || "");
        setNotification(`Branch "${target.name}" deleted.`);
        notify.success(`Branch "${target.name}" deleted.`);
      },
    });
  };

  const handleAddLocationSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLocationName.trim()) return notify.warning("Location or Bin name is required");
    if (branches.length === 0) return notify.warning("Register a warehouse branch first.");
    const targetName = newLocationTargetBranch || currentBranch.name;
    const updated = branches.map((b) => {
      if (b.name === targetName) {
        const existing = b.locations || [];
        if (existing.includes(newLocationName.trim())) return b;
        return {
          ...b,
          locations: [...existing, newLocationName.trim()],
        };
      }
      return b;
    });
    if (!(await saveBranches(updated))) return;
    setNotification(`Storage location "${newLocationName.trim()}" added to ${targetName}.`);
    notify.success(`Storage location "${newLocationName.trim()}" added to ${targetName}.`);
    setNewLocationName("");
    setShowAddLocationModal(false);
  };

  const handleAssignItemLocation = (branchId: string, productId: string, location: string) => {
    if (location === "+ New Location") {
      setNewLocationTargetBranch(currentBranch.name);
      setShowAddLocationModal(true);
      return;
    }
    const updated = branches.map((b) => {
      if (b.id === branchId) {
        return {
          ...b,
          itemLocations: {
            ...(b.itemLocations || {}),
            [productId]: location,
          },
        };
      }
      return b;
    });
    void saveBranches(updated);
  };

  const handleBranchTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferProductId) return notify.warning("Please select a product");
    if (!transferFromBranch || !transferToBranch)
      return notify.warning("Register at least two warehouse branches before recording a branch transfer.");
    if (transferFromBranch === transferToBranch) return notify.warning("Source and destination branch cannot be the same");
    setIsSubmittingMovement(true);
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "branch_transfer",
          productId: transferProductId,
          quantity: Number(transferQty),
          fromBranch: transferFromBranch,
          toBranch: transferToBranch,
          challanNumber: transferChallan || `TRF-${Date.now().toString().slice(-4)}`,
          notes: transferNotes,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to transfer stock");
      }

      // No per-branch stock figures are derived here: the transfer record
      // above is the real movement; stock totals stay global (see
      // getProductStockInBranch honesty note).

      setNotification(`Stock transfer dispatched successfully from ${transferFromBranch} to ${transferToBranch}`);
      notify.success(`Stock transfer dispatched successfully from ${transferFromBranch} to ${transferToBranch}`);
      setTransferNotes("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingMovement(false);
    }
  };

  const handleReceiveTransfer = async (transfer: any) => {
    const outstanding = Math.max(
      0,
      (Number(transfer.quantitySent) || 0) - (Number(transfer.quantityReceived) || 0)
    );
    const form = receiveForms[transfer.id] || {
      quantityReceived: String(outstanding),
      closeShort: false,
      discrepancyNote: "",
    };
    const qty = Number(form.quantityReceived);
    // Zero is valid when closing short (nothing arrived at all).
    if (!Number.isFinite(qty) || qty < 0 || (qty === 0 && !form.closeShort))
      return notify.warning("Enter the quantity received");
    if (form.closeShort && !form.discrepancyNote.trim())
      return notify.warning("A discrepancy note is required when closing a transfer short");
    setReceivingTransferId(transfer.id);
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "receive_transfer",
          transferId: transfer.id,
          quantityReceived: qty,
          closeShort: form.closeShort || undefined,
          discrepancyNote: form.discrepancyNote.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to receive transfer");
      }
      notify.success(`Transfer ${transfer.transferNumber} received (${qty} ${transfer.product?.unit || "units"})`);
      setReceiveForms((prev) => {
        const next = { ...prev };
        delete next[transfer.id];
        return next;
      });
      await loadTransfers();
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setReceivingTransferId(null);
    }
  };

  const handleStockAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustProductId) return notify.warning("Please select a product");
    setIsSubmittingMovement(true);
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "stock_adjustment",
          productId: adjustProductId,
          quantity: Number(adjustQty),
          type: adjustType,
          reason: adjustReason,
          notes: adjustNotes,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to record adjustment");
      }
      setNotification(`Stock audit adjustment recorded (${adjustType === "increase" ? "+" : "-"}${adjustQty})`);
      notify.success(`Stock audit adjustment recorded (${adjustType === "increase" ? "+" : "-"}${adjustQty})`);
      setAdjustNotes("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingMovement(false);
    }
  };

  const handleWorkshopConsumption = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workshopProductId) return notify.warning("Please select a product");
    setIsSubmittingMovement(true);
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "workshop_consumption",
          productId: workshopProductId,
          quantity: Number(workshopQty),
          workshopUnit: workshopBench,
          technicianName: workshopTech,
          notes: workshopNotes,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to log workshop consumption");
      }
      setNotification("Workshop internal consumption recorded and stock updated.");
      notify.success("Workshop internal consumption recorded and stock updated.");
      setWorkshopNotes("");
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingMovement(false);
    }
  };

  const handleCheckoutEquipment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAssetForCheckout || !checkoutEmployeeId) return notify.warning("Please select equipment and technician");
    setIsSubmittingMovement(true);
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "checkout_equipment",
          assetId: selectedAssetForCheckout.id,
          employeeId: checkoutEmployeeId,
          assignedBy: "Storekeeper",
          conditionNotes: checkoutNotes,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to checkout equipment");
      }
      setNotification(`Equipment '${selectedAssetForCheckout.name}' checked out to technician`);
      notify.success(`Equipment '${selectedAssetForCheckout.name}' checked out to technician`);
      setSelectedAssetForCheckout(null);
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    } finally {
      setIsSubmittingMovement(false);
    }
  };

  const handleReturnEquipment = (asset: any) => {
    // No pre-filled condition: the inspector types what they actually saw.
    setEquipmentReturn({ asset, notes: "" });
  };

  const submitEquipmentReturn = async () => {
    if (!equipmentReturn) return;
    const { asset } = equipmentReturn;
    const notes = equipmentReturn.notes.trim();
    if (!notes) return notify.warning("Enter the return inspection condition.");
    const latestAssignment = asset.assignments?.[0];
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "return_equipment",
          assetId: asset.id,
          assignmentId: latestAssignment?.id,
          conditionNotes: notes,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to return equipment");
      }
      setNotification(`Equipment '${asset.name}' returned to tool crib storage.`);
      notify.success(`Equipment '${asset.name}' returned to tool crib storage.`);
      setEquipmentReturn(null);
      loadData();
    } catch (err: any) {
      notify.error(err.message);
    }
  };

  const tabs: Array<{ id: string; label: string; icon: React.ReactNode; badge?: string; count?: number }> = [
    { id: "stock", label: "Stock Levels", icon: <Package className="w-3.5 h-3.5" />, badge: lowStockCount > 0 ? `${lowStockCount} Low` : undefined },
    // The Storekeeper Queue tab is only offered to roles holding one of the
    // queue action keys (its section below is gated the same way).
    ...(canUseStorekeeperQueue
      ? [{ id: "storekeeper", label: "Storekeeper Queue", icon: <ClipboardList className="w-3.5 h-3.5" />, count: pendingStorekeeperCount }]
      : []),
    { id: "branches", label: "Branches & Movements", icon: <Building className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="space-y-6 max-w-7xl mx-auto">
      <ConfirmDialog
        open={!!pendingConfirm}
        title={pendingConfirm?.title || ""}
        message={pendingConfirm?.message || ""}
        confirmLabel={pendingConfirm?.confirmLabel || "Confirm"}
        danger={!!pendingConfirm?.danger}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => { const a = pendingConfirm?.action; setPendingConfirm(null); void a?.(); }}
      />
      {equipmentReturn && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Return equipment">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl">
            <h3 className="text-sm font-bold text-[#18181B]">Return {equipmentReturn.asset.name} to tool crib</h3>
            <label className="mt-4 block text-xs font-semibold text-[#52525B]">
              Return inspection condition *
              <input
                autoFocus
                value={equipmentReturn.notes}
                onChange={(e) => setEquipmentReturn({ ...equipmentReturn, notes: e.target.value })}
                placeholder="e.g. Returned clean, functional & calibrated"
                className="mt-1 w-full rounded-lg border border-[#D4D4D8] px-3 py-2 text-sm"
              />
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" onClick={() => setEquipmentReturn(null)} className="h-9 rounded-lg border border-[#D4D4D8] px-4 text-xs font-bold">Cancel</button>
              <button type="button" onClick={submitEquipmentReturn} className="h-9 rounded-lg bg-[#0D7A5F] px-4 text-xs font-bold text-white">Record return</button>
            </div>
          </div>
        </div>
      )}
      {/* Enterprise Page Header */}
      <PageHeader
        breadcrumbs={[{ label: "Warehouse & Stock" }]}
        title="Warehouse & Stock Management"
        subtitle="Comprehensive inventory levels, parts tracking, on-job field allocations, and multi-branch movements"
        actions={
          <div className="flex items-center gap-2">
            {canCreateProduct && (
              <button
                type="button"
                onClick={() => {
                  setStockModalTab("new_service");
                  setNewServiceSku(generateServiceSku(products));
                  setShowAddStockModal(true);
                }}
                className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                <Wrench className="w-3.5 h-3.5" />
                + Add Service
              </button>
            )}
            {canCreateProduct && (
              <button
                type="button"
                onClick={() => {
                  setStockModalTab("new_product");
                  setShowAddStockModal(true);
                }}
                className="h-8 px-3 rounded-lg border border-[#D4D4D8] hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none"
              >
                <Package className="w-3.5 h-3.5 text-[#71717A]" />
                New Material
              </button>
            )}
            {canRestock && (
              <button
                type="button"
                onClick={() => {
                  if (products.length > 0 && !restockProductId) {
                    setRestockProductId(products[0].id);
                    setRestockUnitCost(String(products[0].costPrice || ""));
                  }
                  setStockModalTab("restock");
                  setShowAddStockModal(true);
                }}
                className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
              >
                <Plus className="w-3.5 h-3.5" />
                + Restock Item
              </button>
            )}
          </div>
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
            aria-label="Dismiss message"
          >
            ✕
          </button>
        </div>
      )}

      {/* Enterprise Saved-View Tab Navigation */}
      <div className="flex items-center border-b border-[#E4E4E7] gap-2 overflow-x-auto bg-white px-4 rounded-xl border shadow-xs">
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => {
                setActiveTab(tab.id as any);
                setSelectedProduct(null);
              }}
              className={`h-11 px-3.5 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition whitespace-nowrap focus-visible:outline-none ${
                isActive
                  ? "border-[#0D7A5F] text-[#0D7A5F]"
                  : "border-transparent text-[#71717A] hover:text-[#18181B] hover:border-[#D4D4D8]"
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
              {tab.badge && (
                <span className="text-[10px] px-1.5 py-0.2 rounded-full font-bold bg-amber-100 text-amber-800">
                  {tab.badge}
                </span>
              )}
              {tab.count !== undefined && tab.count > 0 && (
                <span className="text-[10px] px-1.5 py-0.2 rounded-full font-mono font-bold bg-rose-100 text-rose-800">
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* TAB 1: STOCK LEVELS */}
      {activeTab === "stock" && (
        <div className="space-y-6">
          {/* Stock Metrics Overview Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div className="bg-white p-4 rounded-xl border border-[#E4E4E7] shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
                  Warehouse Stock
                </span>
                <div className="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center">
                  <Package className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-[#18181B]">
                  {totalWarehouseUnits.toLocaleString()}
                </span>
                <span className="text-xs text-[#71717A]">units in storage</span>
              </div>
              <p className="text-[11px] text-[#71717A] mt-1">Available physical materials & parts</p>
            </div>

            <div className="bg-white p-4 rounded-xl border border-blue-200/80 bg-blue-50/20 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-blue-900">
                  Stock on Job / Field
                </span>
                <div className="w-7 h-7 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center">
                  <Truck className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-blue-900">
                  {totalStockOnJobUnits.toLocaleString()}
                </span>
                <span className="text-xs text-blue-700">units issued</span>
              </div>
              <p className="text-[11px] text-blue-800/80 mt-1">
                Active parts held by field technicians
              </p>
            </div>

            <div className="bg-white p-4 rounded-xl border border-[#E4E4E7] shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
                  Total Material Stock
                </span>
                <div className="w-7 h-7 rounded-lg bg-zinc-100 text-zinc-700 flex items-center justify-center">
                  <Layers className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-[#18181B]">
                  {totalEnterpriseUnits.toLocaleString()}
                </span>
                <span className="text-xs text-[#71717A]">combined units</span>
              </div>
              <p className="text-[11px] text-[#71717A] mt-1">Warehouse + Field technician holdings</p>
            </div>

            <div className="bg-white p-4 rounded-xl border border-purple-200/80 bg-purple-50/20 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-purple-900">
                  Predefined Services
                </span>
                <div className="w-7 h-7 rounded-lg bg-purple-100 text-purple-700 flex items-center justify-center">
                  <Wrench className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-bold font-mono text-purple-900">
                  {serviceProducts.length}
                </span>
                <span className="text-xs text-purple-700">active packages</span>
              </div>
              <p className="text-[11px] text-purple-800/80 mt-1">
                On-demand labor, wash & repairs
              </p>
            </div>

            <div className="bg-white p-4 rounded-xl border border-[#E4E4E7] shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
                  Reorder Alerts
                </span>
                <div
                  className={`w-7 h-7 rounded-lg flex items-center justify-center ${
                    lowStockCount > 0 ? "bg-amber-100 text-amber-800" : "bg-zinc-100 text-zinc-600"
                  }`}
                >
                  <AlertTriangle className="w-4 h-4" />
                </div>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span
                  className={`text-2xl font-bold font-mono ${
                    lowStockCount > 0 ? "text-amber-700" : "text-[#18181B]"
                  }`}
                >
                  {lowStockCount}
                </span>
                <span className="text-xs text-[#71717A]">materials low</span>
              </div>
              <p className="text-[11px] text-[#71717A] mt-1">Parts requiring procurement PR</p>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            {/* Header & Controls Toolbar */}
            <div className="px-5 py-4 bg-gradient-to-r from-zinc-50/80 to-white border-b border-[#E4E4E7] flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Catalog Inventory & Predefined Services
                  </h3>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-600 font-semibold border border-zinc-200">
                    {filteredProducts.length} {filteredProducts.length === 1 ? "item" : "items"}
                  </span>
                </div>
                <p className="text-[11px] text-[#71717A] mt-0.5">
                  Physical warehouse stock, live job dispatches, and predefined billable technician service packages.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {/* Filter chips */}
                <div className="inline-flex rounded-xl p-1 bg-[#F4F4F5] border border-[#E4E4E7] text-xs">
                  <button
                    type="button"
                    onClick={() => setStockFilter("all")}
                    className={`px-3 py-1 rounded-lg font-semibold transition ${
                      stockFilter === "all"
                        ? "bg-white text-[#18181B] shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-[#18181B]"
                    }`}
                  >
                    All ({products.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setStockFilter("physical")}
                    className={`px-2.5 py-1 rounded-lg font-semibold inline-flex items-center gap-1.5 transition ${
                      stockFilter === "physical"
                        ? "bg-[#0D7A5F] text-white shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-[#0D7A5F]"
                    }`}
                  >
                    <Package className="w-3 h-3" />
                    Physical ({physicalProducts.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setStockFilter("services")}
                    className={`px-2.5 py-1 rounded-lg font-semibold inline-flex items-center gap-1.5 transition ${
                      stockFilter === "services"
                        ? "bg-indigo-600 text-white shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-indigo-700"
                    }`}
                  >
                    <Wrench className="w-3 h-3" />
                    Services ({serviceProducts.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setStockFilter("field")}
                    className={`px-2.5 py-1 rounded-lg font-semibold inline-flex items-center gap-1.5 transition ${
                      stockFilter === "field"
                        ? "bg-blue-600 text-white shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-blue-700"
                    }`}
                  >
                    <Truck className="w-3 h-3" />
                    On Job ({productsOnJobCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setStockFilter("low")}
                    className={`px-2.5 py-1 rounded-lg font-semibold inline-flex items-center gap-1.5 transition ${
                      stockFilter === "low"
                        ? "bg-amber-600 text-white shadow-2xs font-bold"
                        : "text-[#71717A] hover:text-amber-700"
                    }`}
                  >
                    <AlertTriangle className="w-3 h-3" />
                    Low ({lowStockCount})
                  </button>
                </div>

                {/* Search Bar */}
                <div className="relative w-64">
                  <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    placeholder="Search SKU, part, or service..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="w-full pl-9 pr-7 py-1.5 rounded-xl border border-[#D4D4D8] text-xs bg-white focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] placeholder:text-zinc-400"
                  />
                  {searchTerm && (
                    <button
                      type="button"
                      onClick={() => setSearchTerm("")}
                      className="absolute right-2.5 top-2 text-zinc-400 hover:text-zinc-600 text-xs"
                      title="Clear search"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Table or Empty State */}
            {filteredProducts.length === 0 ? (
              <div className="py-14 px-4 text-center">
                <div className="w-12 h-12 rounded-2xl bg-zinc-100 text-zinc-400 flex items-center justify-center mx-auto mb-3">
                  <Package className="w-6 h-6" />
                </div>
                <h4 className="text-sm font-bold text-zinc-800">No inventory items or services found</h4>
                <p className="text-xs text-zinc-500 mt-1 max-w-sm mx-auto">
                  {searchTerm
                    ? `No results match "${searchTerm}". Try checking your spelling or clearing filters.`
                    : "No items match the selected category filter."}
                </p>
                {(searchTerm || stockFilter !== "all") && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchTerm("");
                      setStockFilter("all");
                    }}
                    className="mt-3.5 px-3 py-1.5 rounded-lg border border-zinc-300 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 transition"
                  >
                    Reset Filters & Search
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="overflow-x-auto max-h-[640px]">
                <table className="w-full text-left text-xs border-collapse">
                  <thead className="sticky top-0 bg-[#F8FAFC] z-10 border-b border-[#E4E4E7]">
                    <tr className="text-[11px] font-semibold text-[#71717A] uppercase tracking-wider">
                      <th className="py-3 px-4">Item Code & Type</th>
                      <th className="py-3 px-4">Description / Service</th>
                      <th className="py-3 px-3 text-center">Stock Unit (UOM)</th>
                      <th className="py-3 px-4 text-center">In Warehouse</th>
                      <th className="py-3 px-4 text-center">Stock on Job</th>
                      <th className="py-3 px-4 text-center">Total Stock</th>
                      <th className="py-3 px-4 text-center">Reorder Point</th>
                      {!isStorekeeper && (
                        <th className="py-3 px-4 text-right">Billable Rate</th>
                      )}
                      <th className="py-3 px-4 text-center">Classification</th>
                      <th className="py-3 px-4 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {paginatedProducts.map((p) => {
                      const isService = isServiceProduct(p);
                      const isLow = !isService && p.stockQuantity <= (p.reorderLevel || 5);
                      const isOut = !isService && p.stockQuantity <= 0;
                      const onJobQty = p.stockOnJob || 0;
                      const totalQty = (p.stockQuantity || 0) + onJobQty;

                      return (
                        <tr
                          key={p.id}
                          className={`transition-colors hover:bg-zinc-50/80 ${
                            isService
                              ? "bg-purple-50/15"
                              : isLow
                              ? "bg-amber-50/25"
                              : ""
                          }`}
                        >
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-bold text-xs text-[#18181B] bg-zinc-100 border border-zinc-200 px-2 py-0.5 rounded-md shadow-2xs">
                                {p.sku}
                              </span>
                              {isService ? (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-purple-100 text-purple-800 border border-purple-200 shrink-0">
                                  <Wrench className="w-2.5 h-2.5 text-purple-700" />
                                  Service
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider bg-emerald-50 text-emerald-800 border border-emerald-200 shrink-0">
                                  <Package className="w-2.5 h-2.5 text-emerald-700" />
                                  Material
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 px-4 max-w-xs">
                            <div className="font-semibold text-xs text-[#18181B]">{p.name}</div>
                          </td>
                          <td className="py-3 px-3 text-center">
                            {isService ? (
                              <span className="text-[10px] font-semibold text-purple-700 bg-purple-50 border border-purple-200/80 px-2 py-0.5 rounded-md capitalize font-mono">
                                {p.unit || "Service"}
                              </span>
                            ) : (
                              <span className="text-[10px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-md font-mono shadow-2xs">
                                {formatStockUnitName(p.unit)}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center font-mono">
                            {isService ? (
                              <span className="text-xs text-zinc-300 font-mono">—</span>
                            ) : isOut ? (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-rose-50 text-rose-700 border border-rose-200 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" />
                                0 <span className="font-normal text-[10px] text-rose-600">{formatStockUnitName(p.unit)}</span>
                              </span>
                            ) : isLow ? (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                {p.stockQuantity} <span className="font-normal text-[10px] text-amber-700">{formatStockUnitName(p.unit)}</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 shadow-2xs">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                {p.stockQuantity} <span className="font-normal text-[10px] text-emerald-700">{formatStockUnitName(p.unit)}</span>
                              </span>
                            )}
                            {!isService && typeof p.stockVariance === "number" && Math.abs(p.stockVariance) > 0.0005 && (
                              <span
                                title="Product counter vs stock ledger variance"
                                className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200"
                              >
                                counter differs by {p.stockVariance > 0 ? "+" : ""}
                                {p.stockVariance}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center">
                            {isService ? (
                              <span className="text-xs text-zinc-300 font-mono">—</span>
                            ) : onJobQty > 0 ? (
                              <button
                                type="button"
                                onClick={() => setActiveAllocationProduct(p)}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 hover:border-blue-300 transition shadow-2xs cursor-pointer group"
                                title="Click to view technician allocations across active jobs"
                              >
                                <Truck className="w-3.5 h-3.5 text-blue-600 shrink-0 group-hover:scale-105 transition-transform" />
                                <span>{onJobQty} <span className="text-[10px] font-normal">{formatStockUnitName(p.unit)}</span></span>
                                <span className="text-[10px] px-1.5 py-0.2 bg-blue-200/80 rounded-full font-mono text-blue-900 font-semibold">
                                  {p.jobAllocations?.length || 1} {p.jobAllocations?.length === 1 ? "job" : "jobs"}
                                </span>
                              </button>
                            ) : (
                              <span className="text-xs text-zinc-300 font-mono">—</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center">
                            {isService ? (
                              <span className="text-xs text-zinc-300 font-mono">—</span>
                            ) : (
                              <div className="font-mono font-bold text-xs text-[#18181B]">
                                {totalQty} <span className="text-[10px] font-normal text-zinc-500">{formatStockUnitName(p.unit)}</span>
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center font-mono">
                            {isService ? (
                              <span className="text-xs text-zinc-300 font-mono">—</span>
                            ) : (
                              <span className="text-xs text-zinc-600 font-medium">
                                {p.reorderLevel || 5} <span className="text-[10px] text-zinc-400 font-normal">{formatStockUnitName(p.unit)}</span>
                              </span>
                            )}
                          </td>
                          {!isStorekeeper && (
                            <td className="py-3 px-4 text-right">
                              <div className="font-mono text-xs font-bold text-[#18181B]">
                                <span>{formatCurrency(p.unitPrice || p.costPrice || 0)}</span>
                                {!isService && (
                                  <span className="text-[10px] font-normal text-zinc-500 ml-1">/{formatStockUnitName(p.unit)}</span>
                                )}
                              </div>
                            </td>
                          )}
                          <td className="py-3 px-4 text-center">
                            {isService ? (
                              <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-purple-50 text-purple-800 border border-purple-200 whitespace-nowrap inline-flex items-center gap-1.5 shadow-2xs">
                                <Sparkles className="w-3 h-3 text-purple-600 shrink-0" />
                                Service
                              </span>
                            ) : isOut ? (
                              <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-rose-50 text-rose-800 border border-rose-200 whitespace-nowrap inline-flex items-center gap-1.5 shadow-2xs">
                                <XCircle className="w-3 h-3 text-rose-600 shrink-0" />
                                Out of Stock
                              </span>
                            ) : isLow ? (
                              <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap inline-flex items-center gap-1.5 shadow-2xs">
                                <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0" />
                                Low Stock
                              </span>
                            ) : (
                              <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap inline-flex items-center gap-1.5 shadow-2xs">
                                <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                                In Stock
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              {isService ? (
                                <>
                                  {canEditProduct && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingProduct(p);
                                        setEditPrice(String(p.unitPrice || 0));
                                        setEditCost(String(p.costPrice || 0));
                                        setEditUnit(p.unit || "service");
                                      }}
                                      className="h-7 px-2.5 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs cursor-pointer focus-visible:outline-none"
                                      title="Edit service billing rate or technician cost"
                                    >
                                      <Pencil className="w-3 h-3" />
                                      Edit Cost
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleViewTimeline(p.id)}
                                    className="h-7 px-2 rounded-lg text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer focus-visible:outline-none"
                                    title="View Stock Audit Log"
                                  >
                                    <History className="w-3.5 h-3.5" />
                                    Log
                                  </button>
                                </>
                              ) : (
                                <>
                                  {canEditProduct && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setEditingProduct(p);
                                        setEditPrice(String(p.unitPrice || 0));
                                        setEditCost(String(p.costPrice || 0));
                                        setEditUnit(formatStockUnitName(p.unit));
                                      }}
                                      className="h-7 px-2.5 rounded-lg bg-zinc-100 hover:bg-zinc-200 text-zinc-700 border border-zinc-200 text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs cursor-pointer focus-visible:outline-none"
                                      title="Edit product unit of measure, billable rate or base cost"
                                    >
                                      <Pencil className="w-3 h-3" />
                                      Edit
                                    </button>
                                  )}
                                  {canOpeningStock && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpeningStockProduct(p);
                                        setOpeningQty("");
                                        setOpeningUnitCost(canSeeCosts ? String(p.costPrice || "") : "");
                                        setOpeningNotes("");
                                      }}
                                      className="h-7 px-2.5 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-semibold inline-flex items-center gap-1 transition shadow-2xs cursor-pointer focus-visible:outline-none"
                                      title="Set opening stock for this item"
                                    >
                                      Opening Stock
                                    </button>
                                  )}
                                  {canRestock && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRestockProductId(p.id);
                                        setRestockUnitCost(String(p.costPrice || ""));
                                        setStockModalTab("restock");
                                        setShowAddStockModal(true);
                                      }}
                                      className="h-7 px-2.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-semibold inline-flex items-center gap-1 transition shadow-xs cursor-pointer focus-visible:outline-none"
                                      title="Inward / Restock item"
                                    >
                                      <Plus className="w-3.5 h-3.5" />
                                      Restock
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => handleViewTimeline(p.id)}
                                    className="h-7 px-2 rounded-lg text-zinc-500 hover:text-zinc-800 hover:bg-zinc-100 text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer focus-visible:outline-none"
                                    title="View Stock Audit Log"
                                  >
                                    <History className="w-3.5 h-3.5" />
                                    Log
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Table Footer with Pagination Controls */}
              <div className="px-4 py-3 bg-[#FAFAFA] border-t border-[#EDEDED] flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[#71717A]">
                <div className="flex items-center gap-3">
                  <span>
                    Showing{" "}
                    <strong className="text-[#18181B] font-mono">
                      {invTotalItems === 0 ? 0 : invStartIndex + 1}–{invEndIndex}
                    </strong>{" "}
                    of <strong className="text-[#18181B] font-mono">{invTotalItems}</strong> catalog items
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <span className="text-xs font-mono text-[#71717A]">
                    Page <strong className="text-[#18181B]">{validInvPage}</strong> of{" "}
                    <strong className="text-[#18181B]">{invTotalPages}</strong>
                  </span>

                  <div className="inline-flex items-center rounded-lg border border-[#D4D4D8] bg-white shadow-2xs overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setInventoryPage((p) => Math.max(1, p - 1))}
                      disabled={validInvPage <= 1}
                      className="px-3 py-1.5 text-xs font-semibold text-[#18181B] hover:bg-[#F4F4F5] disabled:opacity-40 disabled:cursor-not-allowed transition border-r border-[#E4E4E7] flex items-center gap-1 cursor-pointer disabled:pointer-events-none"
                      aria-label="Previous page"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      Previous
                    </button>
                    <button
                      type="button"
                      onClick={() => setInventoryPage((p) => Math.min(invTotalPages, p + 1))}
                      disabled={validInvPage >= invTotalPages}
                      className="px-3 py-1.5 text-xs font-semibold text-[#18181B] hover:bg-[#F4F4F5] disabled:opacity-40 disabled:cursor-not-allowed transition flex items-center gap-1 cursor-pointer disabled:pointer-events-none"
                      aria-label="Next page"
                    >
                      Next
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
          </div>

          {/* Product Movement Timeline & Allocations Drawer */}
          {selectedProduct && (
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-5 space-y-4 animate-in fade-in">
              <div className="flex items-center justify-between pb-3 border-b border-[#E4E4E7]">
                <div>
                  <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                    Stock Audit Log: {selectedProduct.name} ({selectedProduct.sku})
                  </h3>
                  <div className="flex items-center gap-3 text-[11px] text-[#71717A] mt-0.5">
                    <span>
                      Warehouse: <strong className="text-[#18181B] font-mono">{selectedProduct.stockQuantity}</strong> {formatStockUnitName(selectedProduct.unit)}
                    </span>
                    <span>•</span>
                    <span>
                      Stock on Job: <strong className="text-blue-700 font-mono">{selectedProduct.stockOnJob || 0}</strong> {formatStockUnitName(selectedProduct.unit)}
                    </span>
                    <span>•</span>
                    <span>
                      Total Stock: <strong className="text-[#18181B] font-mono">{(selectedProduct.stockQuantity || 0) + (selectedProduct.stockOnJob || 0)}</strong> {formatStockUnitName(selectedProduct.unit)}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedProduct(null)}
                  className="text-xs text-[#0D7A5F] font-semibold hover:underline"
                >
                  Close Log
                </button>
              </div>

              {/* Active Field Allocations in Timeline View */}
              {selectedProduct.jobAllocations && selectedProduct.jobAllocations.length > 0 && (
                <div className="p-3 bg-blue-50/50 border border-blue-200 rounded-lg space-y-2">
                  <div className="flex items-center justify-between text-xs font-bold text-blue-900">
                    <span className="flex items-center gap-1.5">
                      <Truck className="w-3.5 h-3.5 text-blue-700" />
                      Active Field Allocations ({selectedProduct.stockOnJob} {formatStockUnitName(selectedProduct.unit)} issued)
                    </span>
                    <span className="text-[11px] font-normal text-blue-800">
                      Currently deployed on {selectedProduct.jobAllocations.length} active work orders
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
                    {selectedProduct.jobAllocations.map((alloc: any, idx: number) => (
                      <div key={idx} className="p-2 bg-white rounded border border-blue-200/80 flex items-center justify-between">
                        <div>
                          <div className="font-mono font-bold text-[#18181B]">{alloc.jobNumber}</div>
                          <div className="text-[11px] text-[#71717A]">{alloc.customerName} • Tech: <span className="text-[#18181B] font-medium">{alloc.technicianName}</span></div>
                        </div>
                        <div className="text-right">
                          <span className="font-mono font-bold text-blue-700 text-xs">
                            {alloc.quantity} {formatStockUnitName(selectedProduct.unit)}
                          </span>
                          <span className="block text-[10px] text-[#71717A]">{alloc.jobStatus}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Ledger Entries Table */}
              {(() => {
                const entries = selectedProduct.stockEntries || selectedProduct.movements || [];
                if (entries.length === 0) {
                  return (
                    <p className="text-xs text-[#71717A] py-4 text-center">No movements recorded yet.</p>
                  );
                }

                return (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                          <th className="py-2.5 px-3">Date</th>
                          <th className="py-2.5 px-3">Type</th>
                          <th className="py-2.5 px-3">Direction</th>
                          <th className="py-2.5 px-3">Reference / Notes</th>
                          <th className="py-2.5 px-3 text-right">Quantity</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {entries.map((m: any) => {
                          const isPositive = m.direction === "in" || m.quantity > 0 || m.refType === "opening_stock";
                          const qty = m.qty ?? m.quantity ?? 0;
                          return (
                            <tr key={m.id} className="hover:bg-[#FAFAFA]">
                              <td className="py-2.5 px-3 font-mono text-[#71717A]">
                                {formatDateTime(m.createdAt)}
                              </td>
                              <td className="py-2.5 px-3 font-bold capitalize text-[#18181B]">
                                <span className="inline-flex items-center gap-1">
                                  {m.refType === "opening_stock" && <FileSpreadsheet className="w-3 h-3 text-emerald-600" />}
                                  {m.refType || m.type || "Movement"}
                                </span>
                              </td>
                              <td className="py-2.5 px-3">
                                <span
                                  className={`px-1.5 py-0.2 text-[10px] font-bold rounded uppercase ${
                                    isPositive ? "bg-emerald-100 text-emerald-800" : "bg-rose-100 text-rose-800"
                                  }`}
                                >
                                  {m.direction || (isPositive ? "IN" : "OUT")}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 text-[#52525B]">{m.notes || m.reference || "—"}</td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold">
                                <span className={isPositive ? "text-emerald-600" : "text-rose-600"}>
                                  {isPositive ? `+${qty}` : `-${qty}`}
                                </span>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: STOREKEEPER QUEUE */}
      {activeTab === "storekeeper" && canUseStorekeeperQueue && (
        <div className="space-y-6">
          {/* Pending Technician Requests */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                Field Technician Material Requests (Queue to Fulfill)
              </h3>
            </div>

            {techRequests.length === 0 ? (
              <p className="text-xs text-[#71717A] p-8 text-center">
                No open inventory requests from field technicians.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Technician</th>
                      <th className="py-2.5 px-4">Requested Item</th>
                      <th className="py-2.5 px-4 text-center">Qty</th>
                      <th className="py-2.5 px-4">Job Reference</th>
                      <th className="py-2.5 px-4 text-center">Status</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {techRequests.map((req) => (
                      <tr key={req.id} className="hover:bg-[#FAFAFA]">
                        <td className="py-3 px-4 font-bold text-[#18181B]">{req.technician?.name}</td>
                        <td className="py-3 px-4 font-medium text-[#18181B]">{req.item}</td>
                        <td className="py-3 px-4 text-center font-mono font-bold">{req.qtyRequested}</td>
                        <td className="py-3 px-4 font-mono text-[#0D7A5F]">{req.job?.jobNumber || "—"}</td>
                        <td className="py-3 px-4 text-center"><StatusBadge status={req.status} /></td>
                        <td className="py-3 px-4 text-right">
                          {["pending", "partially_issued"].includes(String(req.status || "").toLowerCase()) ? (
                            canFulfillRequests ? (
                              req.job?.hasAssignedTechnician === false ? (
                                <span className="inline-flex flex-col items-end gap-0.5">
                                  <button
                                    type="button"
                                    disabled
                                    title="No technician assigned to this job"
                                    className="h-8 px-3 rounded-lg bg-[#E4E4E7] text-[#71717A] text-xs font-semibold inline-flex items-center gap-1.5 cursor-not-allowed"
                                  >
                                    <Package className="w-3.5 h-3.5" />
                                    Issue & Deduct Stock
                                  </button>
                                  <span className="text-[10px] font-medium text-rose-600">
                                    No technician assigned
                                  </span>
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleRejectRequest(req)}
                                  className="h-8 px-3 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-800 text-xs font-semibold inline-flex items-center gap-1.5 transition"
                                >
                                  Reject
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleFulfillRequestClick(req)}
                                  className="h-8 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-semibold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                                >
                                  <Package className="w-3.5 h-3.5" />
                                  Issue & Deduct Stock
                                </button>
                                </span>
                              )
                            ) : (
                              <span className="text-xs text-[#71717A] font-medium">Awaiting storekeeper</span>
                            )
                          ) : (
                            <span className="text-xs text-emerald-700 font-semibold">✓ Issued</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Pending Technician Returns */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <h3 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                Field Material Returns (Awaiting Physical Verification)
              </h3>
            </div>

            {techReturns.length === 0 ? (
              <p className="text-xs text-[#71717A] p-8 text-center">
                No returned materials pending physical inspection.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                      <th className="py-2.5 px-4">Technician</th>
                      <th className="py-2.5 px-4">Returned Item</th>
                      <th className="py-2.5 px-4 text-center">Qty Returned</th>
                      <th className="py-2.5 px-4">Job Reference</th>
                      <th className="py-2.5 px-4 text-center">Status</th>
                      <th className="py-2.5 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E4E7]">
                    {techReturns.map((ret) => (
                      <tr key={ret.id} className="hover:bg-[#FAFAFA]">
                        <td className="py-3 px-4 font-bold text-[#18181B]">{ret.technician?.name}</td>
                        <td className="py-3 px-4 font-medium text-[#18181B]">{ret.item}</td>
                        <td className="py-3 px-4 text-center font-mono font-bold">{ret.qtyReturned}</td>
                        <td className="py-3 px-4 font-mono text-[#0D7A5F]">{ret.job?.jobNumber || "—"}</td>
                        <td className="py-3 px-4 text-center"><StatusBadge status={ret.status} /></td>
                        <td className="py-3 px-4 text-right">
                          {ret.status === "Pending" ? (
                            canAcknowledgeReturns ? (
                              <button
                                type="button"
                                onClick={() => setReturnConfirm(ret)}
                                className="h-8 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Acknowledge & Restock
                              </button>
                            ) : (
                              <span className="text-xs text-[#71717A] font-medium">Awaiting storekeeper</span>
                            )
                          ) : (
                            <span className="text-xs text-emerald-700 font-semibold">✓ Restocked</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}



      {/* =================================================================== */}
      {/* CONFIRMATION MODAL: ISSUE & DEDUCT STOCK (Storekeeper Queue)        */}
      {/* =================================================================== */}
      {fulfillConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#18181B]">Issue & Deduct Stock?</h3>
              <p className="text-xs text-[#52525B] mt-1.5 leading-relaxed">
                This deducts warehouse stock and posts COGS immediately. Confirm the
                exact item being issued:
              </p>
              <dl className="mt-3 space-y-1.5 text-xs bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg p-3">
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Item</dt>
                  <dd className="font-bold text-[#18181B] text-right">
                    {fulfillConfirm.product.name}
                    {fulfillConfirm.product.sku ? (
                      <span className="block text-[10px] font-mono font-medium text-[#71717A]">
                        SKU: {fulfillConfirm.product.sku}
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Quantity to issue</dt>
                  <dd className="font-mono font-bold text-[#18181B]">
                    {fulfillConfirm.quantity}
                    {Number(fulfillConfirm.request.qtyIssued || 0) > 0
                      ? ` (remaining of ${fulfillConfirm.request.qtyRequested} requested)`
                      : ""}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Job</dt>
                  <dd className="font-mono font-bold text-[#0D7A5F]">
                    {fulfillConfirm.request.job?.jobNumber || "—"}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Assigned technician</dt>
                  <dd className="font-bold text-[#18181B] text-right">
                    {fulfillConfirm.request.job?.assignedTechnicianName ||
                      fulfillConfirm.request.technician?.name ||
                      "—"}
                  </dd>
                </div>
                {fulfillConfirm.request.technician?.name &&
                  fulfillConfirm.request.job?.assignedTechnicianName &&
                  fulfillConfirm.request.technician.name !==
                    fulfillConfirm.request.job.assignedTechnicianName && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-[#71717A] font-medium">Requested by</dt>
                      <dd className="font-bold text-[#18181B] text-right">
                        {fulfillConfirm.request.technician.name}
                      </dd>
                    </div>
                  )}
              </dl>
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                disabled={isConfirmingAction}
                onClick={() => setFulfillConfirm(null)}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isConfirmingAction}
                onClick={executeFulfillRequest}
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                {isConfirmingAction ? "Issuing..." : "Yes, Issue & Deduct"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* CONFIRMATION MODAL: ACKNOWLEDGE & RESTOCK (Storekeeper Queue)       */}
      {/* =================================================================== */}
      {returnConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl border border-[#E4E4E7] space-y-4 animate-in fade-in zoom-in-95">
            <div className="w-12 h-12 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#18181B]">Acknowledge & Restock?</h3>
              <p className="text-xs text-[#52525B] mt-1.5 leading-relaxed">
                This returns the material to warehouse stock and reverses its issue
                cost. Confirm you have physically inspected the returned item:
              </p>
              <dl className="mt-3 space-y-1.5 text-xs bg-[#FAFAFA] border border-[#E4E4E7] rounded-lg p-3">
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Item</dt>
                  <dd className="font-bold text-[#18181B] text-right">{returnConfirm.item}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Quantity returned</dt>
                  <dd className="font-mono font-bold text-[#18181B]">{returnConfirm.qtyReturned}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Job</dt>
                  <dd className="font-mono font-bold text-[#0D7A5F]">
                    {returnConfirm.job?.jobNumber || "—"}
                  </dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-[#71717A] font-medium">Technician</dt>
                  <dd className="font-bold text-[#18181B] text-right">
                    {returnConfirm.technician?.name || "—"}
                  </dd>
                </div>
              </dl>
            </div>
            <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                disabled={isConfirmingAction}
                onClick={() => setReturnConfirm(null)}
                className="px-4 py-2 text-xs font-semibold text-[#71717A] hover:text-[#18181B] rounded-lg hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isConfirmingAction}
                onClick={executeAcknowledgeReturn}
                className="px-4 py-2 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                {isConfirmingAction ? "Restocking..." : "Yes, Acknowledge & Restock"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: BRANCHES & MULTI-MOVEMENT HUB */}
      {activeTab === "branches" && (
        <div className="space-y-6">
          {/* Branch Overview Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-xl border border-[#E4E4E7] shadow-xs">
            <div>
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
                <Building className="w-4 h-4 text-[#0D7A5F]" />
                Warehouse Network & Regional Hubs
              </h3>
              <p className="text-xs text-[#71717A] mt-0.5">
                Manage branch warehouses, view total stock on hand, and configure storage bins/locations
              </p>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {canManageBranches && (<>
              <button
                type="button"
                disabled={branches.length === 0}
                onClick={() => {
                  setNewLocationTargetBranch(currentBranch.name);
                  setShowAddLocationModal(true);
                }}
                className="h-8 px-3 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] disabled:opacity-50 text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs"
              >
                <MapPin className="w-3.5 h-3.5 text-[#71717A]" />
                + Add Storage Location
              </button>
              <button
                type="button"
                onClick={openCreateBranchModal}
                className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs focus-visible:outline-none"
              >
                <Plus className="w-3.5 h-3.5" />
                + Add Warehouse / Branch
              </button>
              </>)}
            </div>
          </div>

          {branchesLoaded && branchesLoadError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800" role="alert">
              Could not load warehouse branches ({branchesLoadError}). Nothing is shown rather than invented depots — reload to retry.
            </div>
          )}
          {branchesLoaded && !branchesLoadError && branches.length === 0 && (
            <div className="rounded-xl border border-dashed border-[#D4D4D8] bg-white px-4 py-5 text-center space-y-2">
              <p className="text-sm font-bold text-[#18181B]">No warehouse branches registered yet</p>
              <p className="text-xs text-[#71717A] max-w-lg mx-auto">
                Stock below is the real company-wide total. Register your actual
                warehouse/depot branches here and they will be saved on the server
                for every user — no sample depots are shown.
              </p>
              {canManageBranches && (
              <button type="button" onClick={openCreateBranchModal} className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5" /> Register first branch
              </button>
              )}
            </div>
          )}

          {/* Branch Overview Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {branches.map((b) => {
              const isSelected = selectedBranch === b.name;
              const totalUnits = getBranchTotalUnits(b);
              const locationsCount = b.locations?.length || 0;

              return (
                <div
                  key={b.id}
                  onClick={() => setSelectedBranch(b.name)}
                  className={`p-4 rounded-xl border transition cursor-pointer shadow-xs flex flex-col justify-between group ${
                    isSelected
                      ? "border-[#0D7A5F] bg-[#0D7A5F]/5 ring-2 ring-[#0D7A5F]"
                      : "bg-white border-[#E4E4E7] hover:border-slate-300"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-[#71717A]">
                        {b.city}
                      </span>
                      <div className="flex items-center gap-1">
                        <span className="text-[9px] px-2 py-0.5 rounded-full font-bold bg-[#F4F4F5] text-[#18181B] font-mono">
                          {b.badge}
                        </span>
                        {canManageBranches && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditBranchModal(b);
                          }}
                          className="p-1 rounded hover:bg-zinc-200/80 text-[#71717A] hover:text-[#18181B] transition opacity-70 group-hover:opacity-100"
                          title="Edit branch details"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        )}
                      </div>
                    </div>

                    <div className="mt-2.5">
                      <h4 className="text-xs font-bold text-[#18181B] line-clamp-1 group-hover:text-[#0D7A5F] transition-colors">
                        {b.name}
                      </h4>
                      <div className="mt-2 flex items-baseline gap-2">
                        <span className="text-xl font-bold font-mono text-[#18181B]">
                          {totalUnits.toLocaleString()}
                        </span>
                        <span className="text-[11px] text-[#71717A]">total units (all warehouses)</span>
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 pt-2.5 border-t border-[#E4E4E7]/80 flex items-center justify-between text-[10px]">
                    <span className="inline-flex items-center gap-1 text-[#71717A] font-medium">
                      <MapPin className="w-3 h-3 text-[#0D7A5F]" />
                      {locationsCount} {locationsCount === 1 ? "storage bin" : "storage bins"}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedBranch(b.name);
                        setActiveMovementSubTab("stock");
                      }}
                      className="font-bold text-[#0D7A5F] hover:underline inline-flex items-center gap-0.5"
                    >
                      View Stock →
                    </button>
                  </div>
                </div>
              );
            })}

            {/* Quick Add Branch Card */}
            {canManageBranches && (
            <div
              onClick={openCreateBranchModal}
              className="p-4 rounded-xl border border-dashed border-[#D4D4D8] hover:border-[#0D7A5F] bg-white hover:bg-emerald-50/20 transition cursor-pointer flex flex-col items-center justify-center text-center group min-h-[140px]"
            >
              <div className="w-9 h-9 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[#0D7A5F] group-hover:scale-110 transition-transform mb-2">
                <Plus className="w-4 h-4" />
              </div>
              <span className="text-xs font-bold text-[#18181B] group-hover:text-[#0D7A5F]">
                + New Warehouse / Branch
              </span>
              <span className="text-[10px] text-[#71717A] mt-0.5">
                Register depot, regional hub, or workshop
              </span>
            </div>
            )}
          </div>

          {/* Selected Branch Details & Storage Bins Strip */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-4 space-y-3">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
              <div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-[#0D7A5F]/10 text-[#0D7A5F] uppercase">
                    Active Scope
                  </span>
                  <h3 className="text-sm font-bold text-[#18181B]">
                    {currentBranch.name} ({currentBranch.city})
                  </h3>
                  <span className="text-xs text-[#71717A]">• {currentBranch.type}</span>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-[#71717A] mt-1 flex-wrap">
                  {currentBranch.incharge && (
                    <span>👤 Incharge: <strong className="text-[#18181B]">{currentBranch.incharge}</strong></span>
                  )}
                  {currentBranch.contact && (
                    <span>📞 Contact: <strong className="text-[#18181B]">{currentBranch.contact}</strong></span>
                  )}
                  {(currentBranch.isCentral ? profile.addressText || currentBranch.address : currentBranch.address) && (
                    <span>📍 Address: <span className="text-[#18181B]">{currentBranch.isCentral ? profile.addressText || currentBranch.address : currentBranch.address}</span></span>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {canManageBranches && (<>
                <button
                  type="button"
                  onClick={() => openEditBranchModal(currentBranch)}
                  className="h-7 px-2.5 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-xs font-semibold text-[#18181B] inline-flex items-center gap-1.5 transition shadow-2xs"
                >
                  <Pencil className="w-3 h-3 text-[#71717A]" />
                  Edit Branch Details
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setNewLocationTargetBranch(currentBranch.name);
                    setShowAddLocationModal(true);
                  }}
                  className="h-7 px-2.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-xs font-semibold text-emerald-900 inline-flex items-center gap-1 transition shadow-2xs"
                >
                  <MapPin className="w-3 h-3 text-emerald-700" />
                  + Add Bin / Zone
                </button>
                {currentBranch.id && !currentBranch.isCentral && canManageBranches && (
                  <button
                    type="button"
                    onClick={() => handleDeleteBranch(currentBranch.id)}
                    className="h-7 px-2 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700 inline-flex items-center gap-1 transition"
                    title="Delete this branch"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
                </>)}
              </div>
            </div>

            {/* Storage Locations / Bins Row */}
            <div className="flex items-center gap-2 flex-wrap text-xs">
              <span className="text-[11px] font-bold text-[#71717A] uppercase tracking-wider flex items-center gap-1 shrink-0">
                <Boxes className="w-3.5 h-3.5 text-[#0D7A5F]" />
                Configured Storage Bins & Locations:
              </span>
              {(currentBranch.locations || []).map((loc) => (
                <span
                  key={loc}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-[#F8FAFC] border border-[#EDEDED] text-[#18181B] shadow-2xs"
                >
                  <MapPin className="w-3 h-3 text-[#0D7A5F]" />
                  {loc}
                </span>
              ))}
              {canManageBranches && (
              <button
                type="button"
                onClick={() => {
                  setNewLocationTargetBranch(currentBranch.name);
                  setShowAddLocationModal(true);
                }}
                className="text-xs text-[#0D7A5F] hover:underline font-bold inline-flex items-center gap-1 ml-1"
              >
                + New Location
              </button>
              )}
            </div>
          </div>

          {/* Movement Hub Navigation & Views */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="flex items-center border-b border-[#E4E4E7] px-4 overflow-x-auto bg-[#FAFAFA]">
              <button
                type="button"
                onClick={() => setActiveMovementSubTab("stock")}
                className={`py-3 px-4 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition ${
                  activeMovementSubTab === "stock"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Package className="w-3.5 h-3.5" />
                <span>Stock & Inventory — Total ({physicalProducts.length})</span>
              </button>

              {canTransfer && (
              <button
                type="button"
                onClick={() => setActiveMovementSubTab("transfer")}
                className={`py-3 px-4 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition ${
                  activeMovementSubTab === "transfer"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <ArrowRightLeft className="w-3.5 h-3.5" />
                <span>Inter-Branch Stock Transfer</span>
              </button>
              )}

              {canAdjust && (
              <button
                type="button"
                onClick={() => setActiveMovementSubTab("adjustment")}
                className={`py-3 px-4 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition ${
                  activeMovementSubTab === "adjustment"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Scale className="w-3.5 h-3.5" />
                <span>Discrepancy Adjustments (+/-)</span>
              </button>
              )}

              {canWorkshopConsume && (
              <button
                type="button"
                onClick={() => setActiveMovementSubTab("workshop")}
                className={`py-3 px-4 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition ${
                  activeMovementSubTab === "workshop"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Wrench className="w-3.5 h-3.5" />
                <span>Internal Workshop Consumption</span>
              </button>
              )}

              {canToolCrib && (
              <button
                type="button"
                onClick={() => setActiveMovementSubTab("equipment")}
                className={`py-3 px-4 text-xs font-semibold inline-flex items-center gap-2 border-b-2 transition ${
                  activeMovementSubTab === "equipment"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Package className="w-3.5 h-3.5" />
                <span>Heavy Equipment & Vacuum Pump Tool-Crib ({equipmentList.length})</span>
              </button>
              )}
            </div>

            {/* SUB-VIEW 0: BRANCH STOCK INVENTORY */}
            {activeMovementSubTab === "stock" && (
              <div className="p-6 space-y-4">
                {/* Search & Filter Header */}
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
                  <div className="flex items-center gap-2 w-full sm:w-auto">
                    <div className="relative flex-1 sm:w-80">
                      <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-[#71717A]" />
                      <input
                        type="text"
                        placeholder={`Search ${currentBranch.name} stock or bin...`}
                        value={branchStockSearch}
                        onChange={(e) => setBranchStockSearch(e.target.value)}
                        className="w-full bg-[#FAFAFA] border border-[#D4D4D8] rounded-lg pl-8 pr-3 py-1.5 text-xs text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-2 w-full sm:w-auto justify-between sm:justify-end flex-wrap">
                    <div className="flex items-center gap-1 bg-[#F4F4F5] p-0.5 rounded-lg border border-[#E4E4E7] text-[11px]">
                      <button
                        type="button"
                        onClick={() => setBranchStockFilter("all")}
                        className={`px-2.5 py-1 rounded font-semibold transition ${
                          branchStockFilter === "all"
                            ? "bg-white text-[#18181B] shadow-2xs font-bold"
                            : "text-[#71717A] hover:text-[#18181B]"
                        }`}
                      >
                        All ({physicalProducts.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setBranchStockFilter("low")}
                        className={`px-2.5 py-1 rounded font-semibold transition ${
                          branchStockFilter === "low"
                            ? "bg-amber-100 text-amber-900 shadow-2xs font-bold"
                            : "text-[#71717A] hover:text-amber-800"
                        }`}
                      >
                        Low Stock ({physicalProducts.filter((p) => {
                          const q = getProductStockInBranch(currentBranch, p);
                          return q <= (p.reorderLevel || 5) && q > 0;
                        }).length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setBranchStockFilter("out")}
                        className={`px-2.5 py-1 rounded font-semibold transition ${
                          branchStockFilter === "out"
                            ? "bg-rose-100 text-rose-900 shadow-2xs font-bold"
                            : "text-[#71717A] hover:text-rose-800"
                        }`}
                      >
                        Depleted ({physicalProducts.filter((p) => getProductStockInBranch(currentBranch, p) === 0).length})
                      </button>
                    </div>

                  </div>
                </div>

                {/* Table of Branch Stock */}
                {(() => {
                  const filteredBranchProducts = physicalProducts.filter((p) => {
                    const q = getProductStockInBranch(currentBranch, p);
                    const assignedLoc = currentBranch.itemLocations?.[p.id] || "";
                    const matchesQuery =
                      p.name.toLowerCase().includes(branchStockSearch.toLowerCase()) ||
                      p.sku.toLowerCase().includes(branchStockSearch.toLowerCase()) ||
                      assignedLoc.toLowerCase().includes(branchStockSearch.toLowerCase());
                    if (!matchesQuery) return false;

                    if (branchStockFilter === "low") {
                      return q <= (p.reorderLevel || 5) && q > 0;
                    }
                    if (branchStockFilter === "out") {
                      return q === 0;
                    }
                    return true;
                  });

                  if (filteredBranchProducts.length === 0) {
                    return (
                      <div className="p-8 text-center text-xs text-[#71717A] bg-[#FAFAFA] rounded-xl border border-dashed border-[#D4D4D8] flex flex-col items-center justify-center gap-3">
                        <p>No items found matching the current search & filter.</p>
                      </div>
                    );
                  }

                  return (
                    <div className="overflow-x-auto border border-[#E4E4E7] rounded-xl shadow-2xs">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-[#F8FAFC] text-[#71717A] font-semibold text-[11px] uppercase tracking-wider border-b border-[#E4E4E7]">
                            <th className="py-2.5 px-4">Item SKU & Name</th>
                            <th className="py-2.5 px-4">Storage Bin / Location</th>
                            <th className="py-2.5 px-4 text-center">Total Stock</th>
                            <th className="py-2.5 px-4 text-right">Unit Value</th>
                            <th className="py-2.5 px-4 text-center">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                          {filteredBranchProducts.map((p) => {
                            const bQty = getProductStockInBranch(currentBranch, p);
                            const isLow = bQty <= (p.reorderLevel || 5) && bQty > 0;
                            const isOut = bQty === 0;
                            const currentLocation = currentBranch.itemLocations?.[p.id] || currentBranch.locations[0] || "Main Bay";

                            return (
                              <tr key={p.id} className="hover:bg-[#F8FAFC]">
                                <td className="py-3 px-4">
                                  <div className="flex items-center gap-2">
                                    <span className="font-mono font-bold text-xs bg-zinc-100 border border-zinc-200 px-2 py-0.5 rounded shadow-2xs">
                                      {p.sku}
                                    </span>
                                    <span className="font-semibold text-xs text-[#18181B]">{p.name}</span>
                                  </div>
                                </td>

                                <td className="py-3 px-4">
                                  <select
                                    value={currentLocation}
                                    onChange={(e) => handleAssignItemLocation(currentBranch.id, p.id, e.target.value)}
                                    className="bg-zinc-50 border border-zinc-200 text-[#18181B] text-[11px] rounded-md px-2 py-1 outline-none font-medium hover:bg-white focus:bg-white cursor-pointer"
                                  >
                                    {(currentBranch.locations || []).map((loc) => (
                                      <option key={loc} value={loc}>
                                        📍 {loc}
                                      </option>
                                    ))}
                                    <option value="+ New Location">+ Add New Location...</option>
                                  </select>
                                </td>

                                <td className="py-3 px-4 text-center font-mono">
                                  {isOut ? (
                                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-rose-50 text-rose-700 border border-rose-200 shadow-2xs">
                                      0 <span className="font-normal text-[10px] text-rose-600">{p.unit || "unit"}</span>
                                    </span>
                                  ) : isLow ? (
                                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200 shadow-2xs">
                                      {bQty} <span className="font-normal text-[10px] text-amber-700">{p.unit || "unit"}</span>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 shadow-2xs">
                                      {bQty} <span className="font-normal text-[10px] text-emerald-700">{p.unit || "unit"}</span>
                                    </span>
                                  )}
                                </td>

                                <td className="py-3 px-4 text-right font-mono font-semibold text-xs text-[#18181B]">
                                  {formatCurrency(p.unitPrice || p.costPrice || 0)}
                                </td>

                                <td className="py-3 px-4 text-center">
                                  {isOut ? (
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800">
                                      Out of Stock
                                    </span>
                                  ) : isLow ? (
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800">
                                      Low Reorder
                                    </span>
                                  ) : (
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800">
                                      In Stock
                                    </span>
                                  )}
                                </td>

                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* SUB-VIEW 1: INTER-BRANCH STOCK TRANSFER */}
            {activeMovementSubTab === "transfer" && canTransfer && (
              <div className="p-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
                <form onSubmit={handleBranchTransfer} className="lg:col-span-1 space-y-4 p-4 rounded-xl border border-slate-200 bg-slate-50/50">
                  <div className="flex items-center gap-2 text-xs font-bold text-[#18181B] pb-2 border-b border-slate-200">
                    <ArrowRightLeft className="w-4 h-4 text-[#0D7A5F]" />
                    Dispatch Stock to Another Branch
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Source Branch (From) *</label>
                    <select
                      value={transferFromBranch}
                      onChange={(e) => setTransferFromBranch(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                    >
                      {branches.map((b) => (
                        <option key={b.id} value={b.name}>
                          {b.name} ({b.city})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Destination Branch (To) *</label>
                    <select
                      value={transferToBranch}
                      onChange={(e) => setTransferToBranch(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                    >
                      {branches.map((b) => (
                        <option key={b.id} value={b.name}>
                          {b.name} ({b.city})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Select Item to Transfer *</label>
                    <select
                      value={transferProductId}
                      onChange={(e) => setTransferProductId(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                      required
                    >
                      <option value="">-- Choose Inventory Item --</option>
                      {physicalProducts.map((p) => {
                        const fromBr = branches.find((b) => b.name === transferFromBranch) || currentBranch;
                        const availableInSource = getProductStockInBranch(fromBr, p);
                        return (
                          <option key={p.id} value={p.id}>
                            {p.name} ({p.sku}) — Total stock: {availableInSource} {p.unit || "unit"}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] font-mono text-[#71717A] mb-1">Quantity *</label>
                      <input
                        type="number"
                        min="1"
                        required
                        value={transferQty}
                        onChange={(e) => setTransferQty(e.target.value)}
                        className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono font-bold"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-mono text-[#71717A] mb-1">Challan #</label>
                      <input
                        type="text"
                        placeholder="TRF-2026-X"
                        value={transferChallan}
                        onChange={(e) => setTransferChallan(e.target.value)}
                        className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Transfer Notes & Vehicle Ref</label>
                    <input
                      type="text"
                      placeholder="e.g. Daewoo Express cargo bilty #9102"
                      value={transferNotes}
                      onChange={(e) => setTransferNotes(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmittingMovement || !transferProductId}
                    className="w-full py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold rounded-lg shadow-xs transition disabled:opacity-50"
                  >
                    {isSubmittingMovement ? "Dispatching..." : "Dispatch Inter-Branch Transfer"}
                  </button>
                </form>

                <div className="lg:col-span-2 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                    <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Recent Branch Movement Challans
                    </h4>
                    <span className="text-[11px] text-[#71717A]">
                      Tracking transfers between {selectedBranch} and regional depots
                    </span>
                  </div>

                  {branchMovements.filter((m) => m.refType === "branch_transfer").length === 0 ? (
                    <div className="p-8 text-center text-xs text-[#71717A] bg-[#FAFAFA] rounded-xl border border-dashed border-[#D4D4D8]">
                      No active inter-branch transfers recorded yet. Dispatch a new transfer on the left.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {branchMovements
                        .filter((m) => m.refType === "branch_transfer")
                        .map((m) => (
                          <div
                            key={m.id}
                            className="p-3 bg-white rounded-xl border border-[#E4E4E7] flex items-center justify-between hover:border-[#0D7A5F]/40 transition text-xs"
                          >
                            <div>
                              <div className="font-bold text-[#18181B]">{m.product?.name || "Inventory Item"}</div>
                              <div className="text-[11px] text-[#71717A]">{m.notes}</div>
                              <div className="text-[10px] font-mono text-[#A1A1AA] mt-0.5">
                                {formatDateTime(m.createdAt)}
                              </div>
                            </div>
                            <div className="text-right">
                              <span className="font-mono font-bold text-rose-600 block text-sm">
                                -{m.qty} {m.product?.unit || "units"}
                              </span>
                              <span className="text-[9px] px-2 py-0.5 rounded-full font-bold bg-blue-50 text-blue-700 border border-blue-200">
                                Dispatched
                              </span>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                {/* Transfers panel: branch-transfer receiving */}
                <div className="lg:col-span-3 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                    <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Transfers — Receiving
                    </h4>
                    <span className="text-[11px] text-[#71717A]">
                      Confirm what actually arrived at the destination branch
                    </span>
                  </div>

                  {stockTransfers.length === 0 ? (
                    <div className="p-8 text-center text-xs text-[#71717A] bg-[#FAFAFA] rounded-xl border border-dashed border-[#D4D4D8]">
                      No stock transfers recorded yet.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {[...stockTransfers]
                        .sort((a, b) => {
                          const aOpen = a.status !== "received" && !a.closedShortAt ? 0 : 1;
                          const bOpen = b.status !== "received" && !b.closedShortAt ? 0 : 1;
                          return aOpen - bOpen;
                        })
                        .map((t) => {
                          const sent = Number(t.quantitySent) || 0;
                          const received = Number(t.quantityReceived) || 0;
                          const outstanding = Math.max(0, sent - received);
                          const isOpen = t.status !== "received" && !t.closedShortAt;
                          const form = receiveForms[t.id] || {
                            quantityReceived: String(outstanding),
                            closeShort: false,
                            discrepancyNote: "",
                          };
                          const setForm = (patch: Partial<typeof form>) =>
                            setReceiveForms((prev) => ({
                              ...prev,
                              [t.id]: { ...form, ...patch },
                            }));
                          return (
                            <div
                              key={t.id}
                              className="p-3 bg-white rounded-xl border border-[#E4E4E7] hover:border-[#0D7A5F]/40 transition text-xs space-y-2"
                            >
                              <div className="flex items-center justify-between gap-3 flex-wrap">
                                <div>
                                  <div className="font-bold text-[#18181B]">
                                    {t.transferNumber} — {t.product?.name || "Inventory Item"}
                                  </div>
                                  <div className="text-[11px] text-[#71717A]">
                                    {t.fromBranch} → {t.toBranch}
                                    {t.challanNumber ? ` • Challan ${t.challanNumber}` : ""}
                                    {t.sentBy ? ` • Sent by ${t.sentBy}` : ""}
                                  </div>
                                  <div className="text-[10px] font-mono text-[#A1A1AA] mt-0.5">
                                    {formatDateTime(t.sentAt)}
                                  </div>
                                </div>
                                <div className="text-right space-y-1">
                                  <div className="font-mono text-[11px] text-[#52525B]">
                                    Sent {sent} • Received {received} • Outstanding{" "}
                                    <span className="font-bold text-[#18181B]">{outstanding}</span>{" "}
                                    {t.product?.unit || "units"}
                                  </div>
                                  <span
                                    className={`inline-block text-[9px] px-2 py-0.5 rounded-full font-bold border ${
                                      t.status === "received"
                                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                        : t.status === "partially_received"
                                        ? "bg-amber-50 text-amber-800 border-amber-200"
                                        : "bg-blue-50 text-blue-700 border-blue-200"
                                    }`}
                                  >
                                    {t.closedShortAt
                                      ? "Closed short"
                                      : t.status === "received"
                                      ? "Received"
                                      : t.status === "partially_received"
                                      ? "Partially received"
                                      : "In transit"}
                                  </span>
                                </div>
                              </div>

                              {!isOpen && (
                                <div className="text-[11px] text-[#71717A]">
                                  {t.receivedBy && <>Received by {t.receivedBy}</>}
                                  {t.lastReceivedAt && <> • Last received {formatDateTime(t.lastReceivedAt)}</>}
                                  {Number(t.discrepancyQty) > 0 && (
                                    <span className="block text-amber-800 font-semibold mt-0.5">
                                      Discrepancy: {t.discrepancyQty} {t.product?.unit || "units"} short
                                      {t.discrepancyNote ? ` — ${t.discrepancyNote}` : ""}
                                    </span>
                                  )}
                                </div>
                              )}

                              {isOpen && (
                                <div className="flex items-end gap-2 flex-wrap pt-1 border-t border-dashed border-[#E4E4E7]">
                                  <div>
                                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                                      Qty received now
                                    </label>
                                    <input
                                      type="number"
                                      min="0"
                                      step="any"
                                      value={form.quantityReceived}
                                      onChange={(e) => setForm({ quantityReceived: e.target.value })}
                                      className="w-28 bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono font-bold"
                                    />
                                  </div>
                                  <label className="flex items-center gap-1.5 text-[11px] font-semibold text-[#52525B] pb-2">
                                    <input
                                      type="checkbox"
                                      checked={form.closeShort}
                                      onChange={(e) => setForm({ closeShort: e.target.checked })}
                                    />
                                    Close short (rest is lost)
                                  </label>
                                  {form.closeShort && (
                                    <div className="flex-1 min-w-[180px]">
                                      <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                                        Discrepancy note *
                                      </label>
                                      <input
                                        type="text"
                                        placeholder="e.g. 2 units damaged in transit"
                                        value={form.discrepancyNote}
                                        onChange={(e) => setForm({ discrepancyNote: e.target.value })}
                                        className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B]"
                                      />
                                    </div>
                                  )}
                                  <button
                                    type="button"
                                    disabled={receivingTransferId === t.id}
                                    onClick={() => handleReceiveTransfer(t)}
                                    className="py-1.5 px-3 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold rounded-lg shadow-xs transition disabled:opacity-50"
                                  >
                                    {receivingTransferId === t.id ? "Receiving..." : "Receive"}
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SUB-VIEW 2: DISCREPANCY ADJUSTMENTS */}
            {activeMovementSubTab === "adjustment" && canAdjust && (
              <div className="p-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
                <form onSubmit={handleStockAdjustment} className="lg:col-span-1 space-y-4 p-4 rounded-xl border border-slate-200 bg-slate-50/50">
                  <div className="flex items-center gap-2 text-xs font-bold text-[#18181B] pb-2 border-b border-slate-200">
                    <Scale className="w-4 h-4 text-amber-600" />
                    Record Stock Audit Adjustment (+/-)
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Adjustment Type *</label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setAdjustType("increase")}
                        className={`py-2 px-3 rounded-lg border text-xs font-bold transition ${
                          adjustType === "increase"
                            ? "bg-emerald-50 border-emerald-500 text-emerald-700 shadow-2xs"
                            : "bg-white border-[#D4D4D8] text-[#71717A]"
                        }`}
                      >
                        + Stock Surplus
                      </button>
                      <button
                        type="button"
                        onClick={() => setAdjustType("decrease")}
                        className={`py-2 px-3 rounded-lg border text-xs font-bold transition ${
                          adjustType === "decrease"
                            ? "bg-rose-50 border-rose-500 text-rose-700 shadow-2xs"
                            : "bg-white border-[#D4D4D8] text-[#71717A]"
                        }`}
                      >
                        - Stock Loss / Deficit
                      </button>
                    </div>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Select Item *</label>
                    <select
                      value={adjustProductId}
                      onChange={(e) => setAdjustProductId(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                      required
                    >
                      <option value="">-- Choose Item to Adjust --</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.sku}) — Current: {p.stockQuantity} {p.unit || "unit"}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Quantity Variance *</label>
                    <input
                      type="number"
                      min="1"
                      required
                      value={adjustQty}
                      onChange={(e) => setAdjustQty(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono font-bold"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Audit Discrepancy Reason *</label>
                    <select
                      value={adjustReason}
                      onChange={(e) => setAdjustReason(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                    >
                      <option value="Audit Physical Variance">Audit Physical Variance (Periodic Stock-Count)</option>
                      <option value="Damaged in Warehouse Handling">Damaged in Warehouse Handling</option>
                      <option value="Refrigerant Gas Cylinder Leakage">Refrigerant Gas Cylinder Leakage / Seal Vent</option>
                      <option value="Expired Chemicals or Vacuum Oil">Expired Chemicals or Vacuum Oil</option>
                      <option value="Incorrect Goods Inward Entry Correction">Inward Receipt Count Correction</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Auditor / Manager Notes</label>
                    <input
                      type="text"
                      placeholder="e.g. Approved by Warehouse Supervisor Qasim"
                      value={adjustNotes}
                      onChange={(e) => setAdjustNotes(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmittingMovement || !adjustProductId}
                    className="w-full py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold rounded-lg shadow-xs transition disabled:opacity-50"
                  >
                    {isSubmittingMovement ? "Recording..." : "Apply Audit Adjustment"}
                  </button>
                </form>

                <div className="lg:col-span-2 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                    <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Audit Adjustment Logs & Write-offs
                    </h4>
                  </div>
                  {branchMovements.filter((m) => m.refType === "stock_adjustment").length === 0 ? (
                    <div className="p-8 text-center text-xs text-[#71717A] bg-[#FAFAFA] rounded-xl border border-dashed border-[#D4D4D8]">
                      No discrepancy adjustments logged for this period.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {branchMovements
                        .filter((m) => m.refType === "stock_adjustment")
                        .map((m) => (
                          <div
                            key={m.id}
                            className="p-3 bg-white rounded-xl border border-[#E4E4E7] flex items-center justify-between hover:border-amber-400 transition text-xs"
                          >
                            <div>
                              <div className="font-bold text-[#18181B]">{m.product?.name || "Stock Item"}</div>
                              <div className="text-[11px] text-[#71717A]">{m.notes}</div>
                              <div className="text-[10px] font-mono text-[#A1A1AA]">{formatDateTime(m.createdAt)}</div>
                            </div>
                            <div className="text-right font-mono font-bold text-sm">
                              <span className={m.direction === "in" ? "text-emerald-600" : "text-rose-600"}>
                                {m.direction === "in" ? `+${m.qty}` : `-${m.qty}`} {m.product?.unit || "unit"}
                              </span>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SUB-VIEW 3: WORKSHOP CONSUMPTION */}
            {activeMovementSubTab === "workshop" && canWorkshopConsume && (
              <div className="p-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
                <form onSubmit={handleWorkshopConsumption} className="lg:col-span-1 space-y-4 p-4 rounded-xl border border-slate-200 bg-slate-50/50">
                  <div className="flex items-center gap-2 text-xs font-bold text-[#18181B] pb-2 border-b border-slate-200">
                    <Wrench className="w-4 h-4 text-[#0D7A5F]" />
                    Record In-House Workshop Consumption
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Select Consumed Item *</label>
                    <select
                      value={workshopProductId}
                      onChange={(e) => setWorkshopProductId(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                      required
                    >
                      <option value="">-- Choose Consumed Material --</option>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.sku}) — Available: {p.stockQuantity} {p.unit || "unit"}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Quantity Consumed *</label>
                    <input
                      type="number"
                      min="1"
                      required
                      value={workshopQty}
                      onChange={(e) => setWorkshopQty(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono font-bold"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Workshop Unit / Bench *</label>
                    <select
                      value={workshopBench}
                      onChange={(e) => setWorkshopBench(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none"
                    >
                      <option value="Compressor Test Bench & Brazing">Compressor Test Bench & Brazing</option>
                      <option value="PCB & Inverter Circuit Diagnostic Lab">PCB & Inverter Circuit Diagnostic Lab</option>
                      <option value="Motor Rewinding & Fan Balancing">Motor Rewinding & Fan Balancing</option>
                      <option value="AC Outdoor Coil Chemical Cleaning Wash">AC Outdoor Coil Chemical Cleaning Wash</option>
                      <option value="General Workshop Fleet Maintenance">General Workshop Fleet Maintenance</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Technician / Mechanic</label>
                    <input
                      type="text"
                      value={workshopTech}
                      onChange={(e) => setWorkshopTech(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B]"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-mono text-[#71717A] mb-1">Work Description / Unit Ref</label>
                    <input
                      type="text"
                      placeholder="e.g. Refurbishing Gree 2-Ton Inverter PCB"
                      value={workshopNotes}
                      onChange={(e) => setWorkshopNotes(e.target.value)}
                      className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={isSubmittingMovement || !workshopProductId}
                    className="w-full py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold rounded-lg shadow-xs transition disabled:opacity-50"
                  >
                    {isSubmittingMovement ? "Logging..." : "Log Internal Consumption"}
                  </button>
                </form>

                <div className="lg:col-span-2 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
                    <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Internal Maintenance & Bench Consumptions
                    </h4>
                  </div>
                  {branchMovements.filter((m) => m.refType === "workshop_consumption").length === 0 ? (
                    <div className="p-8 text-center text-xs text-[#71717A] bg-[#FAFAFA] rounded-xl border border-dashed border-[#D4D4D8]">
                      No internal workshop consumptions recorded yet.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {branchMovements
                        .filter((m) => m.refType === "workshop_consumption")
                        .map((m) => (
                          <div
                            key={m.id}
                            className="p-3 bg-white rounded-xl border border-[#E4E4E7] flex items-center justify-between hover:border-[#0D7A5F]/40 transition text-xs"
                          >
                            <div>
                              <div className="font-bold text-[#18181B]">{m.product?.name || "Materials"}</div>
                              <div className="text-[11px] text-[#71717A]">{m.notes}</div>
                              <div className="text-[10px] font-mono text-[#A1A1AA]">{formatDateTime(m.createdAt)}</div>
                            </div>
                            <div className="text-right">
                              <span className="font-mono font-bold text-rose-600 block text-sm">
                                -{m.qty} {m.product?.unit || "units"}
                              </span>
                              <span className="text-[9px] px-2 py-0.5 rounded-full font-bold bg-amber-50 text-amber-800 border border-amber-200">
                                In-House Internal
                              </span>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SUB-VIEW 4: HEAVY EQUIPMENT & VACUUM PUMP TOOL-CRIB */}
            {activeMovementSubTab === "equipment" && canToolCrib && (
              <div className="p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
                  <div>
                    <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider">
                      Physical Tool & Heavy Equipment Register
                    </h4>
                    <p className="text-[11px] text-[#71717A]">
                      Vacuum pumps, recovery units, digital manifolds, and oxy-acetylene torches issued to technicians
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono text-[#71717A]">
                      {equipmentList.filter((e) => e.status === "Assigned").length} in field •{" "}
                      {equipmentList.filter((e) => e.status === "In Storage").length} in storage
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {equipmentList.map((asset) => {
                    const isAssigned = asset.status === "Assigned";
                    const currentAssignment = asset.assignments?.[0];

                    return (
                      <div
                        key={asset.id}
                        className={`p-4 rounded-xl border transition shadow-xs flex flex-col justify-between ${
                          isAssigned
                            ? "bg-blue-50/30 border-blue-200"
                            : "bg-white border-[#E4E4E7]"
                        }`}
                      >
                        <div>
                          <div className="flex items-center justify-between">
                            <span className="font-mono font-bold text-xs text-[#0D7A5F]">{asset.tag}</span>
                            <span
                              className={`text-[10px] px-2 py-0.5 rounded-full font-bold font-mono ${
                                isAssigned
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-emerald-100 text-emerald-800"
                              }`}
                            >
                              {asset.status}
                            </span>
                          </div>
                          <h5 className="font-bold text-[#18181B] text-sm mt-1">{asset.name}</h5>
                          <span className="text-[11px] text-[#71717A] font-mono block">
                            Category: {asset.category}
                          </span>

                          {isAssigned && currentAssignment && (
                            <div className="mt-3 p-2.5 rounded-lg bg-blue-100/60 border border-blue-200/80 text-xs text-blue-950 space-y-1">
                              <div className="font-bold flex items-center justify-between">
                                <span>Checked Out To:</span>
                                <span className="font-mono">{currentAssignment.employee?.name || "Technician"}</span>
                              </div>
                              <div className="text-[11px] text-blue-800">
                                Date: {new Date(currentAssignment.assignedAt).toLocaleDateString("en-GB", { timeZone: "Asia/Karachi" })}
                              </div>
                              {currentAssignment.conditionNotes && (
                                <div className="text-[10px] text-blue-900 italic">
                                  &quot;{currentAssignment.conditionNotes}&quot;
                                </div>
                              )}
                            </div>
                          )}
                        </div>

                        {canToolCrib && (
                          <div className="pt-4 mt-3 border-t border-[#E4E4E7] flex items-center justify-end gap-2">
                            {isAssigned ? (
                              <button
                                type="button"
                                onClick={() => handleReturnEquipment(asset)}
                                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" /> Return to Tool-Crib
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setSelectedAssetForCheckout(asset)}
                                className="px-3 py-1.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold transition shadow-xs inline-flex items-center gap-1.5"
                              >
                                <Package className="w-3.5 h-3.5" /> Check Out to Tech
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* CHECKOUT EQUIPMENT SIDE DRAWER */}
          <SideDrawer
            isOpen={Boolean(selectedAssetForCheckout)}
            onClose={() => setSelectedAssetForCheckout(null)}
            width="max-w-md"
            title={
              <div className="flex items-center gap-2">
                <Package className="w-4 h-4 text-[#0D7A5F]" />
                <span>Issue Equipment to Field Tech</span>
              </div>
            }
            subtitle={
              selectedAssetForCheckout ? (
                <span className="font-mono">
                  {selectedAssetForCheckout.tag} — {selectedAssetForCheckout.name}
                </span>
              ) : undefined
            }
            bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
          >
            <form onSubmit={handleCheckoutEquipment} className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
              <div>
                <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                  Assign to Technician *
                </label>
                <select
                  required
                  value={checkoutEmployeeId}
                  onChange={(e) => setCheckoutEmployeeId(e.target.value)}
                  className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] outline-none focus:ring-2 focus:ring-[#0D7A5F]"
                >
                  <option value="">-- Select Field Technician --</option>
                  {technicians.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({t.designation || "HVAC Tech"})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                  Pre-Issue Inspection & Calibration Notes
                </label>
                <input
                  type="text"
                  value={checkoutNotes}
                  onChange={(e) => setCheckoutNotes(e.target.value)}
                  className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs text-[#18181B] focus:ring-2 focus:ring-[#0D7A5F] outline-none"
                  placeholder="e.g. Gauge calibrated, oil level ok"
                />
              </div>

              <div className="flex justify-end gap-2 pt-4 border-t border-[#EDEDED]">
                <button
                  type="button"
                  onClick={() => setSelectedAssetForCheckout(null)}
                  className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] font-semibold hover:bg-zinc-50 transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingMovement || !checkoutEmployeeId}
                  className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold shadow-xs transition disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {isSubmittingMovement ? "Issuing..." : "Confirm Checkout"}
                </button>
              </div>
            </form>
          </SideDrawer>
        </div>
      )}



      {/* ADD STOCK / CREATE PRODUCT SIDE DRAWER */}
      <SideDrawer
        isOpen={showAddStockModal}
        onClose={() => setShowAddStockModal(false)}
        width="max-w-xl"
        customHeader={
          <div className="px-6 py-4.5 border-b border-[#E4E4E7] flex items-center justify-between bg-[#FAFAFA] shrink-0">
            <div className="flex items-center gap-2.5">
              <div
                className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                  stockModalTab === "new_service"
                    ? "bg-purple-100 text-purple-700"
                    : "bg-[#0D7A5F]/10 text-[#0D7A5F]"
                }`}
              >
                {stockModalTab === "new_service" ? (
                  <Wrench className="w-4 h-4" />
                ) : (
                  <Package className="w-4 h-4" />
                )}
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">
                  {stockModalTab === "restock"
                    ? "Add / Inward Stock"
                    : stockModalTab === "new_service"
                    ? "Register Predefined Service"
                    : "Register New Material / Spare Part"}
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  {stockModalTab === "restock"
                    ? "Direct warehouse stock replenishment & automatic ledger posting"
                    : stockModalTab === "new_service"
                    ? "Define billable labor, chemical wash, inspection, or diagnostic packages"
                    : "Register physical parts, refrigerants, or equipment in warehouse catalog"}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowAddStockModal(false)}
              className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-[#F4F4F5] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
      >

            {/* Sub-tab Navigation */}
            <div className="flex border-b border-[#E4E4E7] px-6 bg-white overflow-x-auto shrink-0">
              {canRestock && (
              <button
                type="button"
                onClick={() => setStockModalTab("restock")}
                className={`py-3 px-3.5 text-xs font-semibold border-b-2 transition whitespace-nowrap ${
                  stockModalTab === "restock"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                Restock Item
              </button>
              )}
              {canCreateProduct && (
              <button
                type="button"
                onClick={() => setStockModalTab("new_product")}
                className={`py-3 px-3.5 text-xs font-semibold border-b-2 transition whitespace-nowrap inline-flex items-center gap-1.5 ${
                  stockModalTab === "new_product"
                    ? "border-[#0D7A5F] text-[#0D7A5F]"
                    : "border-transparent text-[#71717A] hover:text-[#18181B]"
                }`}
              >
                <Package className="w-3.5 h-3.5" />
                + New Material
              </button>
              )}
              {canCreateProduct && (
              <button
                type="button"
                onClick={() => {
                  setStockModalTab("new_service");
                  if (!newServiceSku || newServiceSku === "SRV-") {
                    setNewServiceSku(generateServiceSku(products));
                  }
                }}
                className={`py-3 px-3.5 text-xs font-semibold border-b-2 transition whitespace-nowrap inline-flex items-center gap-1.5 ${
                  stockModalTab === "new_service"
                    ? "border-indigo-600 text-indigo-700"
                    : "border-transparent text-[#71717A] hover:text-indigo-600"
                }`}
              >
                <Wrench className="w-3.5 h-3.5" />
                + Predefined Service
              </button>
              )}
            </div>

            {/* Drawer Scrollable Body */}
            <div className="flex-1 overflow-y-auto">

            {/* TAB 1: RESTOCK EXISTING ITEM */}
            {stockModalTab === "restock" && canRestock && (
              <form onSubmit={handleRestockSubmit} className="p-5 space-y-4">
                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Select Product to Restock *
                  </label>
                  <select
                    value={restockProductId}
                    onChange={(e) => {
                      setRestockProductId(e.target.value);
                      const sel = products.find((p) => p.id === e.target.value);
                      if (sel) setRestockUnitCost(String(sel.costPrice || ""));
                    }}
                    className="w-full bg-[#FAFAFA] p-2.5 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
                    required
                  >
                    <option value="" disabled>-- Select a Product --</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.sku}) — Available: {p.stockQuantity} {formatStockUnitName(p.unit)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Quantity to Add *
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={restockQuantity}
                      onChange={(e) => setRestockQuantity(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold text-[#18181B]"
                      required
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      {isStorekeeper ? "Unit Cost (Masked)" : "Unit Cost (PKR)"}
                    </label>
                    {isStorekeeper ? (
                      <div className="w-full bg-amber-50/70 border border-amber-200 rounded-lg p-2 text-xs text-amber-800 font-mono">
                        Cost Masked for Storekeeper
                      </div>
                    ) : (
                      <input
                        type="number"
                        min="0"
                        value={restockUnitCost}
                        onChange={(e) => setRestockUnitCost(e.target.value)}
                        placeholder="e.g. 8500"
                        className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold text-[#18181B]"
                      />
                    )}
                  </div>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Procurement Source / Vendor
                  </label>
                  <select
                    value={restockSource}
                    onChange={(e) => setRestockSource(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                  >
                    <option value="Local Wholesale Market (Karachi/Lahore)">Local Wholesale Market (Karachi/Lahore)</option>
                    <option value="Haier Official Distributor Pakistan">Haier Official Distributor Pakistan</option>
                    <option value="Gree / DWP Official Depot">Gree / DWP Official Depot</option>
                    <option value="Direct Cash Float Purchase">Direct Cash Float Purchase</option>
                    <option value="Physical Stock Audit Adjustment">Physical Stock Audit Adjustment</option>
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Paid From
                  </label>
                  <select
                    value={restockPaidFrom}
                    onChange={(e) => setRestockPaidFrom(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                  >
                    <option value="">{defaultPaidFromLabel}</option>
                    {paidFromAccounts.map((a) => (
                      <option key={a.code} value={a.code}>
                        {a.code} — {a.name}
                      </option>
                    ))}
                    {mappingsKnown ? (
                      apAccountOption && (
                        <option value={apAccountOption.code}>
                          {apAccountOption.code} — On credit ({apAccountOption.name})
                        </option>
                      )
                    ) : (
                      <option value="21101">21101 — On credit (Accounts Payable)</option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Adjustment Notes / Memo
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Replenishment for peak summer AC rush"
                    value={restockNotes}
                    onChange={(e) => setRestockNotes(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
                  />
                </div>

                {/* Stock Level Preview */}
                {(() => {
                  const sel = products.find((p) => p.id === restockProductId);
                  if (!sel) return null;
                  const currentQty = sel.stockQuantity;
                  const added = Number(restockQuantity) || 0;
                  const newQty = currentQty + added;
                  const totalCost = added * (Number(restockUnitCost) || sel.costPrice || 0);

                  return (
                    <div className="p-3 bg-[#F4F4F5] rounded-lg border border-[#E4E4E7] text-xs space-y-1">
                      <div className="flex justify-between font-medium text-[#71717A]">
                        <span>Current Stock:</span>
                        <span className="font-mono font-bold text-[#18181B]">{currentQty} {formatStockUnitName(sel.unit)}</span>
                      </div>
                      <div className="flex justify-between font-medium text-[#0D7A5F]">
                        <span>New Balance After Inward:</span>
                        <span className="font-mono font-bold">{newQty} {formatStockUnitName(sel.unit)}</span>
                      </div>
                      <div className="flex justify-between font-medium text-[#71717A] pt-1 border-t border-[#E4E4E7]">
                        <span>Total Inventory Asset Value Added:</span>
                        {isStorekeeper ? (
                          <span className="text-[10px] font-semibold text-amber-800 bg-amber-50 px-2 py-0.5 rounded border border-amber-200 font-mono">
                            Cost Masked
                          </span>
                        ) : (
                          <span className="font-mono font-bold text-[#18181B]">{formatCurrency(totalCost)}</span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                  <button
                    type="button"
                    onClick={() => setShowAddStockModal(false)}
                    className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingStock || !restockProductId}
                    className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                  >
                    {isSubmittingStock ? "Saving..." : "Confirm & Inward Stock"}
                  </button>
                </div>
              </form>
            )}



            {/* TAB 3: CREATE NEW PRODUCT */}
            {stockModalTab === "new_product" && canCreateProduct && (
              <form ref={productFormRef} onSubmit={handleCreateProductSubmit} className="p-5 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <FormField
                    label="SKU / Item Code"
                    required
                    labelClassName="text-xs font-semibold text-[#18181B] block mb-1"
                    error={productSkuError}
                    showError={showProductError("sku", productSkuError)}
                  >
                    {({ invalid }) => (
                      <input
                        type="text"
                        placeholder="e.g. PCB-GREE-1.5T"
                        value={newProductSku}
                        onChange={(e) => setNewProductSku(e.target.value.toUpperCase())}
                        onBlur={() => touchProductField("sku")}
                        className={cn(
                          "w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold uppercase",
                          invalid && INVALID_FIELD_CLS
                        )}
                      />
                    )}
                  </FormField>
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold text-[#18181B] block">
                        Unit of Measure *
                      </label>
                      <Link
                        href="/settings/stock-units"
                        target="_blank"
                        className="text-[10px] text-[#0D7A5F] hover:underline flex items-center gap-1 font-semibold"
                        title="Manage stock units in Settings"
                      >
                        Manage Units ↗
                      </Link>
                    </div>
                    <select
                      value={isCustomUnit ? "CUSTOM" : newProductUnit}
                      onChange={(e) => {
                        if (e.target.value === "CUSTOM") {
                          setIsCustomUnit(true);
                        } else {
                          setIsCustomUnit(false);
                          setNewProductUnit(e.target.value);
                        }
                      }}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B] font-medium"
                    >
                      {configuredStockUnits.map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                      {canStockUnits && <option value="CUSTOM">+ Other Custom Unit...</option>}
                    </select>
                    {isCustomUnit && (
                      <input
                        type="text"
                        placeholder="Type custom unit (e.g. Box, Drum, Pair)..."
                        value={customUnitInput}
                        onChange={(e) => setCustomUnitInput(e.target.value)}
                        className="mt-1.5 w-full bg-white p-2 rounded-lg text-xs border border-[#0D7A5F] focus:outline-none text-[#18181B] animate-in fade-in font-medium"
                        required
                      />
                    )}
                  </div>
                </div>

                <FormField
                  label="Product / Part Name"
                  required
                  labelClassName="text-xs font-semibold text-[#18181B] block mb-1"
                  error={productNameError}
                  showError={showProductError("name", productNameError)}
                >
                  {({ invalid }) => (
                    <input
                      type="text"
                      placeholder="e.g. Gree 1.5-Ton Inverter PCB Main Board"
                      value={newProductName}
                      onChange={(e) => setNewProductName(e.target.value)}
                      onBlur={() => touchProductField("name")}
                      className={cn(
                        "w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-medium",
                        invalid && INVALID_FIELD_CLS
                      )}
                    />
                  )}
                </FormField>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Cost Price (PKR) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      placeholder="e.g. 8500"
                      value={newProductCost}
                      onChange={(e) => setNewProductCost(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold"
                      required
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Selling Price (PKR) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      placeholder="e.g. 14500"
                      value={newProductPrice}
                      onChange={(e) => setNewProductPrice(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold"
                      required
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Initial Opening Stock {canOpeningStock ? "*" : "(needs inventory.opening_stock)"}
                    </label>
                    <input
                      type="number"
                      min="0"
                      value={canOpeningStock ? newProductQty : "0"}
                      onChange={(e) => setNewProductQty(e.target.value)}
                      disabled={!canOpeningStock}
                      title={!canOpeningStock ? "Opening stock requires the inventory.opening_stock permission; the item is created with zero stock." : undefined}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono font-bold disabled:opacity-50"
                      required={canOpeningStock}
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Low Stock Alert Threshold
                    </label>
                    <input
                      type="number"
                      min="1"
                      value={newProductMinAlert}
                      onChange={(e) => setNewProductMinAlert(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none font-mono"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                  <button
                    type="button"
                    onClick={() => setShowAddStockModal(false)}
                    className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingStock || !newProductSku || !newProductName}
                    className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]"
                  >
                    {isSubmittingStock ? "Creating..." : "Save & Add to Catalog"}
                  </button>
                </div>
              </form>
            )}

            {/* TAB 4: CREATE PREDEFINED SERVICE */}
            {stockModalTab === "new_service" && canCreateProduct && (
              <form noValidate onSubmit={handleCreateServiceSubmit} className="p-5 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="text-xs font-semibold text-[#18181B]">
                        Service Code / SKU *
                      </label>
                      <div className="flex items-center gap-1.5">
                        <span className="text-[9px] text-purple-700 bg-purple-100/80 px-1.5 py-0.2 rounded font-bold uppercase tracking-wider border border-purple-200">
                          Auto
                        </span>
                        <button
                          type="button"
                          onClick={() => setNewServiceSku(generateServiceSku(products))}
                          className="text-[#71717A] hover:text-purple-700 transition p-0.5 rounded hover:bg-purple-100"
                          title="Regenerate Service Code"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                    <input
                      type="text"
                      placeholder="e.g. SRV-001"
                      value={newServiceSku}
                      onChange={(e) => setNewServiceSku(e.target.value.toUpperCase())}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-indigo-500 focus:outline-none font-mono font-bold uppercase text-[#18181B]"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#18181B] block mb-1">
                      Cost (PKR) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      placeholder="e.g. 3500"
                      value={newServiceCost}
                      onChange={(e) => setNewServiceCost(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-indigo-500 focus:outline-none font-mono font-bold text-indigo-700"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Service Name & Title *
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Split AC Deep Jet Wash & Anti-Bacterial Treatment"
                    value={newServiceName}
                    onChange={(e) => setNewServiceName(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-indigo-500 focus:outline-none font-medium text-[#18181B]"
                    required
                  />
                </div>

                <div>
                  <label className="text-xs font-semibold text-[#18181B] block mb-1">
                    Scope / Description Notes
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Includes blower disassembly, high pressure water jet, chemical foam coil cleaning"
                    value={newServiceNotes}
                    onChange={(e) => setNewServiceNotes(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2 rounded-lg text-xs border border-[#D4D4D8] focus:ring-2 focus:ring-indigo-500 focus:outline-none text-[#18181B]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-3 border-t border-[#E4E4E7]">
                  <button
                    type="button"
                    onClick={() => setShowAddStockModal(false)}
                    className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingStock}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 inline-flex items-center gap-1.5"
                  >
                    <Wrench className="w-3.5 h-3.5" />
                    {isSubmittingStock ? "Saving..." : "Save Predefined Service"}
                  </button>
                </div>
              </form>
            )}
            </div>
      </SideDrawer>

      {openingStockProduct && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={() => setOpeningStockProduct(null)}>
          <form onSubmit={handleSetOpeningStock} className="bg-white rounded-xl shadow-xl w-full max-w-md p-5 space-y-4" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-[#18181B]">Set Opening Stock — {openingStockProduct.name}</h3>
            <div>
              <label className="block text-xs font-semibold text-[#3F3F46] mb-1">Opening quantity *</label>
              <input type="number" min="0" step="any" required value={openingQty} onChange={(e) => setOpeningQty(e.target.value)} className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs font-mono" />
            </div>
            {canSeeCosts && (
              <div>
                <label className="block text-xs font-semibold text-[#3F3F46] mb-1">Unit cost (PKR)</label>
                <input type="number" min="0" step="any" value={openingUnitCost} onChange={(e) => setOpeningUnitCost(e.target.value)} className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs font-mono" />
              </div>
            )}
            <div>
              <label className="block text-xs font-semibold text-[#3F3F46] mb-1">Notes</label>
              <input type="text" value={openingNotes} onChange={(e) => setOpeningNotes(e.target.value)} className="w-full border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs" />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E4E4E7]">
              <button type="button" onClick={() => setOpeningStockProduct(null)} className="px-3.5 py-1.5 text-xs font-semibold text-[#71717A] hover:bg-[#F4F4F5] rounded-lg">Cancel</button>
              <button type="submit" disabled={isSavingOpening} className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white rounded-lg text-xs font-bold">{isSavingOpening ? "Saving..." : "Record Opening Stock"}</button>
            </div>
          </form>
        </div>
      )}

      {/* QUICK EDIT SERVICE / PRODUCT RATE SIDE DRAWER */}
      <SideDrawer
        isOpen={Boolean(editingProduct)}
        onClose={() => setEditingProduct(null)}
        width="max-w-md"
        customHeader={
          <div className="px-6 py-4.5 border-b border-[#E4E4E7] flex items-center justify-between bg-purple-50/50 shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-purple-100 text-purple-700 flex items-center justify-center">
                <Pencil className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">
                  {editingProduct && isServiceProduct(editingProduct) ? "Edit Service Cost" : "Edit Price & Cost"}
                </h3>
                <p className="text-[11px] text-[#71717A] font-mono truncate max-w-[220px]">
                  {editingProduct?.sku} • {editingProduct?.name}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setEditingProduct(null)}
              className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-[#F4F4F5] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
      >
        {editingProduct && (
          <form onSubmit={handleQuickUpdateProduct} className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
            {isServiceProduct(editingProduct) ? (
              <div>
                <label className="font-semibold text-[#18181B] block mb-1">
                  {canSeeCosts ? "Cost (PKR) *" : "Billing rate (PKR) * (cost masked)"}
                </label>
                <input
                  type="number"
                  min="0"
                  required
                  value={editPrice}
                  onChange={(e) => {
                    setEditPrice(e.target.value);
                    setEditCost(e.target.value);
                  }}
                  className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none text-indigo-700"
                />
              </div>
            ) : (
              <>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-semibold text-[#18181B] block">
                      Stock Unit of Measure (UOM)
                    </label>
                    <Link
                      href="/settings/stock-units"
                      target="_blank"
                      className="text-[10px] text-[#0D7A5F] hover:underline font-semibold"
                    >
                      Manage Units ↗
                    </Link>
                  </div>
                  <select
                    value={editUnit}
                    onChange={(e) => setEditUnit(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-medium text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none text-[#18181B]"
                  >
                    {configuredStockUnits.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                    {!configuredStockUnits.includes(editUnit) && editUnit && (
                      <option value={editUnit}>{editUnit}</option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="font-semibold text-[#18181B] block mb-1">
                    Customer Billable Rate (PKR) *
                  </label>
                  <input
                    type="number"
                    min="0"
                    required
                    value={editPrice}
                    onChange={(e) => setEditPrice(e.target.value)}
                    className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label className="font-semibold text-[#18181B] block mb-1">
                    Standard Labor / Base Cost (PKR){canSeeCosts ? "" : " (masked)"}
                  </label>
                  {canSeeCosts ? (
                    <input
                      type="number"
                      min="0"
                      value={editCost}
                      onChange={(e) => setEditCost(e.target.value)}
                      className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-mono font-bold text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                    />
                  ) : (
                    <div className="w-full bg-[#F4F4F5] p-2.5 rounded-lg border border-[#E4E4E7] font-mono text-xs text-[#71717A]">••••••</div>
                  )}
                </div>
              </>
            )}

            <div className="flex items-center justify-end gap-2 pt-4 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setEditingProduct(null)}
                className="px-3.5 py-1.5 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isUpdatingProduct}
                className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                {isUpdatingProduct ? "Saving..." : isServiceProduct(editingProduct) ? "Update Cost" : "Update Product & Rates"}
              </button>
            </div>
          </form>
        )}
      </SideDrawer>

      {/* ACTIVE FIELD ALLOCATIONS (STOCK ON JOB) SIDE DRAWER */}
      <SideDrawer
        isOpen={Boolean(activeAllocationProduct)}
        onClose={() => setActiveAllocationProduct(null)}
        width="max-w-2xl"
        customHeader={
          <div className="px-6 py-4.5 border-b border-[#E4E4E7] flex items-center justify-between bg-[#FAFAFA] shrink-0">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center">
                <Truck className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">
                  Active Field Allocations: {activeAllocationProduct?.name}
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  SKU: <span className="font-mono font-semibold">{activeAllocationProduct?.sku}</span> • Units issued to technicians on active service jobs
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setActiveAllocationProduct(null)}
              className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-[#F4F4F5] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
      >

        {activeAllocationProduct && (
          <>
            <div className="flex-1 overflow-y-auto p-6 space-y-5">
              {/* Summary Stats */}
              <div className="grid grid-cols-3 gap-3">
                <div className="p-3 bg-[#FAFAFA] rounded-lg border border-[#E4E4E7]">
                  <span className="text-[10px] font-semibold uppercase text-[#71717A] block">Warehouse Storage</span>
                  <span className="text-lg font-bold font-mono text-[#18181B]">
                    {activeAllocationProduct.stockQuantity} {formatStockUnitName(activeAllocationProduct.unit)}
                  </span>
                </div>
                <div className="p-3 bg-blue-50/60 rounded-lg border border-blue-200">
                  <span className="text-[10px] font-semibold uppercase text-blue-800 block">Stock on Job (Field)</span>
                  <span className="text-lg font-bold font-mono text-blue-900">
                    {activeAllocationProduct.stockOnJob || 0} {formatStockUnitName(activeAllocationProduct.unit)}
                  </span>
                </div>
                <div className="p-3 bg-[#FAFAFA] rounded-lg border border-[#E4E4E7]">
                  <span className="text-[10px] font-semibold uppercase text-[#71717A] block">Total Stock</span>
                  <span className="text-lg font-bold font-mono text-[#18181B]">
                    {(activeAllocationProduct.stockQuantity || 0) + (activeAllocationProduct.stockOnJob || 0)} {formatStockUnitName(activeAllocationProduct.unit)}
                  </span>
                </div>
              </div>

              {/* Allocations Table */}
              <div>
                <h4 className="text-xs font-bold text-[#18181B] uppercase tracking-wider mb-2">
                  Active Work Order Deployments
                </h4>
                {(!activeAllocationProduct.jobAllocations || activeAllocationProduct.jobAllocations.length === 0) ? (
                  <p className="text-xs text-[#71717A] py-8 text-center border rounded-lg border-dashed">
                    No active job allocations found. All units are currently in physical warehouse storage.
                  </p>
                ) : (
                  <div className="border border-[#E4E4E7] rounded-lg overflow-hidden">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-[#F4F4F5] border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase">
                        <tr>
                          <th className="py-2.5 px-3">Job #</th>
                          <th className="py-2.5 px-3">Customer</th>
                          <th className="py-2.5 px-3">Technician</th>
                          <th className="py-2.5 px-3 text-center">Status</th>
                          <th className="py-2.5 px-3 text-right">Qty Issued</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E4E4E7]">
                        {activeAllocationProduct.jobAllocations.map((alloc: any, idx: number) => (
                          <tr key={idx} className="hover:bg-[#FAFAFA]">
                            <td className="py-2.5 px-3 font-mono font-bold text-[#18181B]">
                              {alloc.jobNumber}
                            </td>
                            <td className="py-2.5 px-3 text-[#18181B]">{alloc.customerName}</td>
                            <td className="py-2.5 px-3 font-medium text-[#18181B]">{alloc.technicianName}</td>
                            <td className="py-2.5 px-3 text-center">
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-100 text-zinc-800 border border-zinc-200">
                                {alloc.jobStatus}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-700">
                              {alloc.quantity} {formatStockUnitName(activeAllocationProduct.unit)}
                            </td>
                            <td className="py-2.5 px-3 text-right">
                              <a
                                href={`/jobs?jobId=${alloc.jobId}`}
                                className="text-[11px] font-semibold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                              >
                                View Job
                                <ExternalLink className="w-3 h-3" />
                              </a>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="px-6 py-3.5 bg-[#FAFAFA] border-t border-[#E4E4E7] flex justify-end shrink-0">
              <button
                type="button"
                onClick={() => setActiveAllocationProduct(null)}
                className="px-5 py-2 bg-white border border-[#D4D4D8] hover:bg-[#F4F4F5] rounded-lg text-xs font-semibold text-[#18181B] transition shadow-2xs"
              >
                Close
              </button>
            </div>
          </>
        )}
      </SideDrawer>

      {/* CREATE / EDIT WAREHOUSE BRANCH MODAL */}
      <SideDrawer
        isOpen={showBranchModal}
        onClose={() => setShowBranchModal(false)}
        width="max-w-lg"
        customHeader={
          <div className="px-6 py-4 border-b border-[#E4E4E7] flex items-center justify-between bg-emerald-50/50 shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-800 flex items-center justify-center">
                <Building className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">
                  {editingBranch ? "Edit Warehouse / Branch" : "Add Warehouse / Branch"}
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  {editingBranch ? `Configure settings for ${editingBranch.name}` : "Create a new depot, hub, or regional storage facility"}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowBranchModal(false)}
              className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-[#F4F4F5] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
      >
        <form onSubmit={handleSaveBranch} className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
          <div>
            <label className="font-semibold text-[#18181B] block mb-1">
              Branch / Warehouse Name *
            </label>
            <input
              type="text"
              required
              placeholder="e.g. Multan Regional Depot"
              value={branchFormName}
              onChange={(e) => setBranchFormName(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-bold text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                City / Region *
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Multan (South)"
                value={branchFormCity}
                onChange={(e) => setBranchFormCity(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                Facility Type
              </label>
              <select
                value={branchFormType}
                onChange={(e) => setBranchFormType(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              >
                <option value="Primary Distribution">Primary Distribution</option>
                <option value="Regional Depot">Regional Depot</option>
                <option value="Workshop Depot">Workshop Depot</option>
                <option value="Field Transit Hub">Field Transit Hub</option>
                <option value="Service Center Spares">Service Center Spares</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                Status Badge Label
              </label>
              <input
                type="text"
                placeholder="e.g. Active Depot, Hub Central"
                value={branchFormBadge}
                onChange={(e) => setBranchFormBadge(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                Manager / Incharge Name
              </label>
              <input
                type="text"
                placeholder="e.g. Zahid Khan (Depot Lead)"
                value={branchFormIncharge}
                onChange={(e) => setBranchFormIncharge(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                Contact Phone / Extension
              </label>
              <input
                type="text"
                placeholder="e.g. +92 300 9876543"
                value={branchFormContact}
                onChange={(e) => setBranchFormContact(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
            <div>
              <label className="font-semibold text-[#18181B] block mb-1">
                Physical Address
              </label>
              <input
                type="text"
                placeholder="e.g. Plot 14, Industrial Area Phase 2"
                value={branchFormAddress}
                onChange={(e) => setBranchFormAddress(e.target.value)}
                className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
              />
            </div>
          </div>

          <div>
            <label className="font-semibold text-[#18181B] block mb-1">
              Storage Bins & Locations (comma or newline separated)
            </label>
            <textarea
              rows={3}
              placeholder="e.g. Zone A - Heavy Storage, Rack 1 - Compressors, Shelf B - Capacitors, Tool Bin"
              value={branchFormLocations}
              onChange={(e) => setBranchFormLocations(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-[#0D7A5F] focus:outline-none text-[#18181B]"
            />
            <p className="text-[10px] text-[#71717A] mt-1">
              These locations will be available when assigning bins to materials stored at this branch.
            </p>
          </div>

          <div className="pt-4 border-t border-[#E4E4E7] flex items-center justify-between">
            {editingBranch && !editingBranch.isCentral ? (
              <button
                type="button"
                onClick={() => {
                  handleDeleteBranch(editingBranch.id);
                  setShowBranchModal(false);
                }}
                className="px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700 transition"
              >
                Delete Branch
              </button>
            ) : <div />}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowBranchModal(false)}
                className="px-4 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs"
              >
                {editingBranch ? "Save Changes" : "Create Branch"}
              </button>
            </div>
          </div>
        </form>
      </SideDrawer>

      {/* ADD STORAGE LOCATION / BIN MODAL */}
      <SideDrawer
        isOpen={showAddLocationModal}
        onClose={() => setShowAddLocationModal(false)}
        width="max-w-md"
        customHeader={
          <div className="px-6 py-4 border-b border-[#E4E4E7] flex items-center justify-between bg-blue-50/50 shrink-0">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-800 flex items-center justify-center">
                <MapPin className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-[#18181B]">
                  Add Storage Location / Bin
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Register an aisle, rack, shelf, or bin within a branch
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowAddLocationModal(false)}
              className="text-[#71717A] hover:text-[#18181B] p-1.5 rounded-lg hover:bg-[#F4F4F5] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        }
        bodyClassName="p-0 flex flex-col flex-1 overflow-hidden"
      >
        <form onSubmit={handleAddLocationSubmit} className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
          <div>
            <label className="font-semibold text-[#18181B] block mb-1">
              Target Branch *
            </label>
            <select
              value={newLocationTargetBranch || currentBranch.name}
              onChange={(e) => setNewLocationTargetBranch(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none text-[#18181B]"
            >
              {branches.map((b) => (
                <option key={b.id} value={b.name}>
                  {b.name} ({b.city})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="font-semibold text-[#18181B] block mb-1">
              Storage Bin / Location Name *
            </label>
            <input
              type="text"
              required
              placeholder="e.g. Rack C-4 - Refrigerant Cylinders"
              value={newLocationName}
              onChange={(e) => setNewLocationName(e.target.value)}
              className="w-full bg-[#FAFAFA] p-2.5 rounded-lg border border-[#D4D4D8] font-bold text-xs focus:ring-2 focus:ring-blue-500 focus:outline-none text-[#18181B]"
            />
          </div>

          <div className="p-3 bg-zinc-50 rounded-lg border border-zinc-200 space-y-1">
            <span className="font-semibold text-[#18181B] block">Current Locations in Selected Branch:</span>
            <div className="flex flex-wrap gap-1 pt-1">
              {((branches.find((b) => b.name === (newLocationTargetBranch || currentBranch.name)) || currentBranch).locations || []).map((loc) => (
                <span key={loc} className="px-2 py-0.5 rounded bg-white border border-zinc-200 text-[10px] text-zinc-700">
                  📍 {loc}
                </span>
              ))}
            </div>
          </div>

          <div className="pt-4 border-t border-[#E4E4E7] flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddLocationModal(false)}
              className="px-4 py-2 text-xs text-[#71717A] hover:text-[#18181B] font-semibold rounded hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-bold transition shadow-xs"
            >
              Add Storage Location
            </button>
          </div>
        </form>
      </SideDrawer>
    </div>
  );
}
