"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { notify } from "@/lib/notify";
import {
  ShoppingBag,
  Search,
  Plus,
  Minus,
  Trash2,
  CreditCard,
  Banknote,
  Building2,
  User,
  CheckCircle2,
  AlertCircle,
  Clock,
  Printer,
  RotateCcw,
  ArrowRight,
  ChevronRight,
  ShieldCheck,
  PauseCircle,
  PlayCircle,
  DollarSign,
  ArrowDownLeft,
  ArrowUpRight,
  X,
  FileText,
  SlidersHorizontal,
  Layers,
  Sparkles,
  ExternalLink,
} from "lucide-react";
import { cn, formatCurrency, formatDateTime } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { usePosEnabled } from "@/lib/pos/usePosEnabled";
import { useCompanyProfile } from "@/hooks/useCompanyProfile";
import { computeTax, findRate, normalizeTaxPolicy, normalizeTaxRates } from "@/lib/tax/taxConfig";

interface ProductItem {
  id: string;
  sku: string;
  name: string;
  unit: string;
  unitPrice: number;
  costPrice: number;
  stockQuantity: number;
  reorderLevel: number;
  // Present when the catalog payload carries them (M3/M7): serialized ACs
  // and PKR 0 items cannot be sold at the counter; category is the real
  // Price List category, not a name-substring guess.
  category?: string | null;
  isSerialized?: boolean;
  minPrice?: number;
}

interface CartItem {
  product: ProductItem;
  quantity: number;
  unitPrice: number;
  discount: number; // PKR flat discount on this line
}

interface HeldCart {
  id: string;
  heldAt: string;
  customerName: string;
  customerId?: string;
  customerPhone?: string;
  items: CartItem[];
  notes?: string;
  orderDiscountType?: "fixed" | "percent";
  orderDiscountValue?: number;
  applyGstTax?: boolean;
}

const newTxKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `tx-${Date.now()}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

export default function PosTerminalPage() {
  const { currentPersona, activeUser, hasPermission } = useRole();
  // Exact API keys: register actions = accounts.cashier_register
  // (/api/pos/register), checkout = pos.sale (/api/pos). accounts.pos alone
  // (delivery/reports/warranty holders) must not see fake write buttons.
  const posEnabled = usePosEnabled();
  const canRegister = hasPermission("accounts.cashier_register");
  const canCheckout = hasPermission("pos.sale");
  const defaultCashierName = activeUser?.name || currentPersona?.name || "Cashier";
  const { profile, legalName } = useCompanyProfile();
  // Navigation & View Modes
  const [activeTab, setActiveTab] = useState<"terminal" | "history" | "shifts">("terminal");

  // Catalog & Data states
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [customers, setCustomers] = useState<any[]>([]);
  const [activeSession, setActiveSession] = useState<any>(null);
  const [recentSales, setRecentSales] = useState<any[]>([]);
  const [pastSessions, setPastSessions] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [accountingConfig, setAccountingConfig] = useState<any>(null);
  const [taxSettings, setTaxSettings] = useState<any>(null);

  // Search & Filters
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("ALL");
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Active Cart State
  const [cart, setCart] = useState<CartItem[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<{ id?: string; name: string; phone: string }>({
    name: "Walk-in Customer",
    phone: "",
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [taxLoadError, setTaxLoadError] = useState<string | null>(null);
  const [qtyDraft, setQtyDraft] = useState<Record<string, string>>({});
  const loadSeqRef = useRef(0);
  // Per-checkout idempotency key (H2): one UUID per cart, reused on retry
  // of that checkout, rotated after success / clear. Never a payload hash.
  const checkoutKeyRef = useRef(newTxKey());
  const submittingRef = useRef(false);
  const shiftKeyRef = useRef(newTxKey());
  const [orderDiscountType, setOrderDiscountType] = useState<"fixed" | "percent">("fixed");
  const [orderDiscountValue, setOrderDiscountValue] = useState<number>(0);
  const [applyGstTax, setApplyGstTax] = useState(false); // 16% PRA GST
  const [orderNotes, setOrderNotes] = useState("");

  // Held Orders State
  const [heldCarts, setHeldCarts] = useState<HeldCart[]>([]);

  // Checkout Modal State
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"cash" | "card" | "transfer" | "credit" | "split">("cash");
  const [amountTendered, setAmountTendered] = useState<string>("");
  const [splitCashAmount, setSplitCashAmount] = useState<string>("");
  const [splitCardAmount, setSplitCardAmount] = useState<string>("");
  const [cardApprovalRef, setCardApprovalRef] = useState<string>("");
  const [isSubmittingCheckout, setIsSubmittingCheckout] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  // Receipt Modal State
  const [completedSale, setCompletedSale] = useState<any>(null);
  const [showReceiptModal, setShowReceiptModal] = useState(false);

  // Shift & Register Modals State
  const [showOpenShiftModal, setShowOpenShiftModal] = useState(false);
  const [openingFloatInput, setOpeningFloatInput] = useState("5000");
  const [cashierNameInput, setCashierNameInput] = useState(defaultCashierName);

  useEffect(() => {
    if (defaultCashierName && (!cashierNameInput || cashierNameInput === "Cashier")) {
      setCashierNameInput(defaultCashierName);
    }
  }, [defaultCashierName]);
  const [showCloseShiftModal, setShowCloseShiftModal] = useState(false);
  const [countedCashInput, setCountedCashInput] = useState("");
  const [closeShiftNotes, setCloseShiftNotes] = useState("");
  const [zReportData, setZReportData] = useState<any>(null);
  const [showZReportModal, setShowZReportModal] = useState(false);
  const [historyQ, setHistoryQ] = useState("");
  const [historyPage, setHistoryPage] = useState(1);
  const [historyTotal, setHistoryTotal] = useState<number | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [showCashDropModal, setShowCashDropModal] = useState(false);
  const [dropType, setDropType] = useState<"cash_in" | "cash_out">("cash_out");
  const [dropAmount, setDropAmount] = useState("");
  const [dropReason, setDropReason] = useState("");
  const [shiftSubmitting, setShiftSubmitting] = useState(false);

  // 1. DATA LOADER
  const loadData = async () => {
    const seq = ++loadSeqRef.current;
    try {
      setIsLoading(true);
      const [posRes, registerRes, configRes] = await Promise.all([
        fetch("/api/pos?action=catalog"),
        fetch("/api/pos/register"),
        fetch("/api/accounting-config"),
      ]);
      const posData = await posRes.json().catch(() => ({}));
      const regData = await registerRes.json().catch(() => ({}));
      const configData = await configRes.json().catch(() => ({}));
      if (seq !== loadSeqRef.current) return; // stale response, a newer load owns the screen (M6)

      const errors: string[] = [];
      if (posRes.ok && posData.success) {
        const fresh: ProductItem[] = posData.products || [];
        setProducts(fresh);
        setCustomers(posData.customers || []);
        setRecentSales(posData.recentSales || []);
        // H1: the catalog payload already carries the open session — a
        // pos.sale cashier without cashier_register must still check out
        // when a manager opened the shift.
        if (posData.activeSession !== undefined) setActiveSession(posData.activeSession || null);
        // L2: re-price / re-stock cart lines from the fresh catalog so a
        // held or long-lived cart never checks out at a stale price.
        setCart((prev) => {
          if (!prev.length) return prev;
          let changed = false;
          const next = prev.map((item) => {
            const p = fresh.find((x) => x.id === item.product.id);
            if (!p) return item;
            const qty = Math.min(item.quantity, Math.max(0, p.stockQuantity));
            if (p.unitPrice !== item.unitPrice || qty !== item.quantity) changed = true;
            return { ...item, product: p, unitPrice: p.unitPrice, quantity: qty };
          }).filter((item) => item.quantity > 0);
          if (changed || next.length !== prev.length) {
            notify.error("Cart refreshed from the latest catalog — a price or stock quantity changed. Check the total before checkout.");
          }
          return next;
        });
      } else {
        errors.push(posData.error || `Catalog failed to load (${posRes.status})`);
      }

      if (registerRes.ok && regData.success) {
        // Register endpoint is the drawer-detail source; it only overrides
        // the catalog session when it actually answered (H1).
        setActiveSession(regData.activeSession || null);
        setPastSessions(regData.pastSessions || []);
      } else if (!canRegister) {
        // Expected for a pure cashier: past shifts/drawer detail need
        // accounts.cashier_register; checkout uses the catalog session.
        setPastSessions([]);
      } else {
        errors.push(regData.error || `Register failed to load (${registerRes.status})`);
      }
      if (configRes.ok) setAccountingConfig(configData);
      else errors.push(`Payment-method config failed to load (${configRes.status}) — default tenders shown`);
      setLoadError(errors.length ? errors.join(" · ") : null);
      try {
        const taxRes = await fetch("/api/settings/taxes", { cache: "no-store" });
        if (taxRes.ok) { setTaxSettings(await taxRes.json()); setTaxLoadError(null); }
        else setTaxLoadError(`Tax settings failed to load (${taxRes.status}) — totals may not match the server until this loads`);
      } catch {
        setTaxLoadError("Tax settings failed to load — totals may not match the server until this loads");
      }
    } catch (e: any) {
      if (seq === loadSeqRef.current) setLoadError(e?.message || "Failed to load POS data — check the connection and retry");
    } finally {
      if (seq === loadSeqRef.current) setIsLoading(false);
    }
  };

  // Sales history via the paged sales_history action (M9), not the silent
  // 30-row catalog window.
  const loadHistory = async (page: number, q: string) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await fetch(`/api/pos?action=sales_history&page=${page}&limit=25&q=${encodeURIComponent(q)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || `Sales history failed (${res.status})`);
      setRecentSales(data.sales || []);
      setHistoryTotal(typeof data.totalCount === "number" ? data.totalCount : null);
      setHistoryPage(data.page || page);
    } catch (e: any) {
      setHistoryError(e.message || "Sales history failed to load");
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    loadData();
    try {
      const saved = JSON.parse(localStorage.getItem("pos-held-carts") || "[]");
      if (Array.isArray(saved)) setHeldCarts(saved);
    } catch { /* held carts are a convenience, never block the terminal */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try { localStorage.setItem("pos-held-carts", JSON.stringify(heldCarts)); } catch { /* storage full/blocked */ }
  }, [heldCarts]);

  // Keyboard shortcut listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "F2") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key === "F12" && cart.length > 0 && !showCheckoutModal && !showReceiptModal) {
        e.preventDefault();
        handleOpenCheckout();
      } else if (e.key === "Escape") {
        if (showReceiptModal) setShowReceiptModal(false);
        // Never close checkout mid-submit: the cart is still full and a
        // reopen + resubmit would post a second sale (H2).
        if (showCheckoutModal && !submittingRef.current) setShowCheckoutModal(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [cart, showCheckoutModal, showReceiptModal]);

  // Product categories come from the real Price List category field (M7) —
  // no name-substring guesswork ("ac" matching "pack", etc.). Until the
  // catalog carries categories, only ALL is shown rather than wrong pills.
  const categories = useMemo(() => {
    const found = Array.from(new Set(products.map((p) => (p.category || "").trim()).filter(Boolean))).sort();
    return ["ALL", ...found];
  }, [products]);
  useEffect(() => {
    if (selectedCategory !== "ALL" && !categories.includes(selectedCategory)) setSelectedCategory("ALL");
  }, [categories, selectedCategory]);

  // Filtered Products
  const filteredProducts = useMemo(() => {
    return products.filter((p) => {
      const q = searchQuery.toLowerCase().trim();
      const matchesQuery =
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.unit.toLowerCase().includes(q) ||
        (p.category || "").toLowerCase().includes(q);
      if (!matchesQuery) return false;
      if (selectedCategory === "ALL") return true;
      return (p.category || "").trim() === selectedCategory;
    });
  }, [products, searchQuery, selectedCategory]);

  // Cart Operations
  const addToCart = (product: ProductItem) => {
    if (product.isSerialized) {
      notify.error(`"${product.name}" is a serialized unit — sell it via AC Hub so indoor/outdoor serials are assigned`);
      return;
    }
    if (!(product.unitPrice > 0)) {
      notify.error(`"${product.name}" has no selling price (PKR 0) — set it in AC Hub Price List first`);
      return;
    }
    if (product.stockQuantity <= 0) {
      notify.error(`"${product.name}" is out of stock`);
      return;
    }
    const inCart = cart.find((item) => item.product.id === product.id);
    if (inCart && inCart.quantity >= product.stockQuantity) {
      notify.error(`Only ${product.stockQuantity} ${product.unit} of "${product.name}" in stock — cart is already at the cap`);
      return;
    }
    setCart((prev) => {
      const existing = prev.find((item) => item.product.id === product.id);
      if (existing) {
        if (existing.quantity >= product.stockQuantity) return prev;
        return prev.map((item) =>
          item.product.id === product.id
            ? { ...item, quantity: item.quantity + 1 }
            : item
        );
      }
      return [
        ...prev,
        {
          product,
          quantity: 1,
          unitPrice: product.unitPrice,
          discount: 0,
        },
      ];
    });
  };

  const updateQuantity = (productId: string, newQty: number) => {
    if (newQty <= 0) {
      removeFromCart(productId);
      return;
    }

    setCart((prev) =>
      prev.map((item) => {
        if (item.product.id === productId) {
          const maxQty = item.product.stockQuantity;
          const clampedQty = Math.min(newQty, maxQty);
          return { ...item, quantity: clampedQty };
        }
        return item;
      })
    );
  };

  const updateItemDiscount = (productId: string, discountAmount: number) => {
    setCart((prev) =>
      prev.map((item) =>
        item.product.id === productId
          ? { ...item, discount: Math.min(Math.max(0, discountAmount || 0), item.quantity * item.unitPrice) }
          : item
      )
    );
  };

  const removeFromCart = (productId: string) => {
    setCart((prev) => prev.filter((item) => item.product.id !== productId));
  };

  const clearCart = () => {
    setCart([]);
    setOrderDiscountValue(0);
    setOrderDiscountType("fixed");
    setApplyGstTax(false);
    setOrderNotes("");
    // Nothing from this sale leaks into the next one (M1): customer back
    // to Walk-in, card auth / tendered / split cleared, new checkout key.
    setSelectedCustomer({ name: "Walk-in Customer", phone: "" });
    setCardApprovalRef("");
    setAmountTendered("");
    setSplitCashAmount("");
    setSplitCardAmount("");
    setQtyDraft({});
    checkoutKeyRef.current = newTxKey();
  };

  // Held Cart Operations — full cart snapshot (M2), persisted to
  // localStorage above so a refresh does not lose parked sales.
  const snapshotCart = (): HeldCart => ({
    id: `HOLD-${newTxKey()}`,
    heldAt: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Karachi" }),
    customerName: selectedCustomer.name,
    customerId: selectedCustomer.id,
    customerPhone: selectedCustomer.phone,
    items: cart.map((i) => ({ ...i })),
    notes: orderNotes,
    orderDiscountType,
    orderDiscountValue,
    applyGstTax,
  });

  const holdCurrentCart = () => {
    if (cart.length === 0) return;
    setHeldCarts((prev) => [snapshotCart(), ...prev]);
    clearCart();
  };

  const restoreHeldCart = (heldId: string) => {
    const target = heldCarts.find((h) => h.id === heldId);
    if (!target) return;
    // Never destroy the live cart: park it first, then restore (M2).
    setHeldCarts((prev) => {
      const rest = prev.filter((h) => h.id !== heldId);
      return cart.length ? [snapshotCart(), ...rest] : rest;
    });
    // Re-price restored lines against the current catalog (L2).
    setCart(target.items.map((item) => {
      const p = products.find((x) => x.id === item.product.id);
      return p ? { ...item, product: p, unitPrice: p.unitPrice, quantity: Math.min(item.quantity, Math.max(0, p.stockQuantity)) } : item;
    }).filter((item) => item.quantity > 0));
    setSelectedCustomer({ id: target.customerId, name: target.customerName, phone: target.customerPhone || "" });
    setOrderNotes(target.notes || "");
    setOrderDiscountType(target.orderDiscountType || "fixed");
    setOrderDiscountValue(target.orderDiscountValue || 0);
    setApplyGstTax(!!target.applyGstTax);
    setCardApprovalRef("");
    checkoutKeyRef.current = newTxKey();
  };

  // Financial Calculations
  const cartSubtotal = useMemo(() => {
    return cart.reduce((sum, item) => {
      const lineTotal = item.quantity * item.unitPrice - item.discount;
      return sum + Math.max(0, lineTotal);
    }, 0);
  }, [cart]);

  const totalDiscount = useMemo(() => {
    const itemsDiscount = cart.reduce((sum, item) => sum + item.discount, 0);
    let orderDisc = 0;
    if (orderDiscountType === "percent") {
      orderDisc = (cartSubtotal * Math.min(100, Math.max(0, orderDiscountValue))) / 100;
    } else {
      orderDisc = Math.min(cartSubtotal, Math.max(0, orderDiscountValue));
    }
    return itemsDiscount + orderDisc;
  }, [cart, cartSubtotal, orderDiscountType, orderDiscountValue]);

  // Tax per Settings > Taxes (POS). The server recalculates the same way and rejects a mismatch.
  const posTaxPolicy = useMemo(() => normalizeTaxPolicy(taxSettings?.policy).pos, [taxSettings]);
  const taxRounding = useMemo(() => normalizeTaxPolicy(taxSettings?.policy).rounding, [taxSettings]);
  const activeSalesTax = useMemo(() => {
    const rates = normalizeTaxRates(taxSettings?.rates ?? accountingConfig?.taxRules);
    if (posTaxPolicy.rateCode) return findRate(rates, posTaxPolicy.rateCode);
    const sales = rates.filter((r) => r.active && r.type !== "withholding" && ["sales", "both"].includes(r.appliesTo));
    return sales.find((r) => r.isDefault) || sales[0] || null;
  }, [taxSettings, accountingConfig, posTaxPolicy]);
  const taxApplies = posTaxPolicy.mode === "always" || (posTaxPolicy.mode === "cashier" && applyGstTax);
  const itemsDiscountTotal = useMemo(() => cart.reduce((sum, item) => sum + item.discount, 0), [cart]);
  const posTaxCalc = useMemo(
    () =>
      computeTax({
        gross: cartSubtotal + itemsDiscountTotal,
        discount: totalDiscount,
        ratePercent: taxApplies ? Number(activeSalesTax?.rate) || 0 : 0,
        inclusive: posTaxPolicy.pricesIncludeTax,
        applyAfterDiscount: posTaxPolicy.applyAfterDiscount,
        rounding: taxRounding,
      }),
    [cartSubtotal, itemsDiscountTotal, totalDiscount, taxApplies, activeSalesTax, posTaxPolicy, taxRounding]
  );
  const taxAmount = posTaxCalc.tax;

  const defaultBank = (accountingConfig?.financialAccounts || []).find((account: any) => account.isDefault && account.kind === "bank")
    || (accountingConfig?.financialAccounts || []).find((account: any) => account.kind === "bank");
  const configuredPaymentTabs = (accountingConfig?.paymentMethods || [])
    .filter((item: any) => item.active)
    .map((item: any) => {
      if (item.kind === "cash") return { id: "cash", label: item.name, icon: Banknote };
      if (item.kind === "card") return { id: "card", label: item.name, icon: CreditCard };
      if (["bank", "digital", "cheque"].includes(item.kind)) return { id: "transfer", label: item.name, icon: Building2 };
      if (item.kind === "credit") return { id: "credit", label: item.name, icon: User };
      if (item.kind === "split") return { id: "split", label: item.name, icon: SlidersHorizontal };
      return null;
    })
    .filter(Boolean)
    .filter((item: any, index: number, items: any[]) => items.findIndex((candidate) => candidate.id === item.id) === index);

  const grandTotal = posTaxCalc.total;

  // Checkout Initiation
  const handleOpenCheckout = () => {
    if (!canCheckout) {
      notify.error("Checkout needs the pos.sale permission — ask an admin to grant it in Settings → Roles");
      return;
    }
    if (!activeSession) {
      // Server rejects sales on a closed register (409); block here with the
      // reason instead of letting the cashier fill the payment modal first.
      notify.error(
        canRegister
          ? "No sale on a closed register — open the register shift first (Open Register Shift, top right)"
          : "No sale on a closed register — a cashier with the accounts.cashier_register permission must open the shift first"
      );
      return;
    }
    // Default to the first CONFIGURED tender (M5): cash must not be
    // reachable when it was removed from the accounting config.
    if (accountingConfig && configuredPaymentTabs.length === 0) {
      notify.error("No active payment methods are configured — add one in Accounting settings before checkout");
      return;
    }
    setCheckoutError(null);
    setPaymentMethod((configuredPaymentTabs[0]?.id as any) || "cash");
    setAmountTendered(String(grandTotal));
    setSplitCashAmount(String(Math.floor(grandTotal / 2)));
    setSplitCardAmount(String(Math.ceil(grandTotal / 2)));
    setShowCheckoutModal(true);
  };

  // Change Calculation
  const tenderedNumber = Number(amountTendered) || 0;
  const changeDue = Math.max(0, Math.round((tenderedNumber - grandTotal) * 100) / 100);

  // Submit Sale Checkout
  const handleCompleteCheckout = async () => {
    if (submittingRef.current) return; // re-entry guard (H2)
    if (configuredPaymentTabs.length && !configuredPaymentTabs.some((t: any) => t.id === paymentMethod)) {
      setCheckoutError("That payment method is not active in the accounting config — pick a configured tender");
      return;
    }
    if (paymentMethod === "cash" && tenderedNumber < grandTotal - 0.01) {
      setCheckoutError(`Tendered cash (PKR ${tenderedNumber.toLocaleString()}) cannot be less than total payable (PKR ${grandTotal.toLocaleString()})`);
      return;
    }
    if (paymentMethod === "credit" && !selectedCustomer.id) {
      setCheckoutError("Credit (khata) needs a registered customer — select the customer first (Walk-in cannot take credit)");
      return;
    }
    if ((paymentMethod === "card" || paymentMethod === "transfer") && !cardApprovalRef.trim()) {
      setCheckoutError(paymentMethod === "card" ? "Enter the card approval / auth code" : "Enter the bank reference / transaction ID");
      return;
    }
    if (paymentMethod === "split") {
      const c = Number(splitCashAmount) || 0;
      const d = Number(splitCardAmount) || 0;
      if (c < 0 || d < 0) {
        setCheckoutError("Split cash and card portions cannot be negative");
        return;
      }
      if (Math.abs(c + d - grandTotal) > 0.01) {
        setCheckoutError(`Split cash (${c}) + card (${d}) must equal total payable (${grandTotal}) exactly`);
        return;
      }
    }

    submittingRef.current = true;
    try {
      setIsSubmittingCheckout(true);
      setCheckoutError(null);

      const payload = {
        action: "checkout",
        items: cart.map((item) => ({
          productId: item.product.id,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          discountAmount: item.discount,
        })),
        paymentMethod,
        amountTendered: paymentMethod === "cash" ? tenderedNumber : paymentMethod === "split" ? Number(splitCashAmount) || 0 : grandTotal,
        changeGiven: paymentMethod === "cash" ? changeDue : 0,
        // Gross subtotal (before line discounts) — matches the server's
        // calculatedSubtotal; discountAmount carries line + order (M13).
        subtotal: Math.round((cartSubtotal + itemsDiscountTotal) * 100) / 100,
        discountAmount: totalDiscount,
        taxAmount,
        applyTax: taxApplies,
        totalAmount: grandTotal,
        customerId: selectedCustomer.id || null,
        customerName: selectedCustomer.name || "Walk-in Customer",
        customerPhone: selectedCustomer.phone || null,
        cashierName: activeSession?.cashierName || defaultCashierName,
        notes: orderNotes ? `${orderNotes}${cardApprovalRef ? ` | Card Auth: ${cardApprovalRef}` : ""}` : cardApprovalRef ? `Card Auth: ${cardApprovalRef}` : null,
        splitDetails: paymentMethod === "split" ? {
          cashAmount: Number(splitCashAmount) || 0,
          cardAmount: Number(splitCardAmount) || 0,
        } : undefined,
      };

      const res = await fetch("/api/pos", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": checkoutKeyRef.current },
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.success) {
        throw new Error(data.error || "Checkout transaction failed");
      }

      setCompletedSale(data.sale);
      setShowCheckoutModal(false);
      setShowReceiptModal(true);
      clearCart(); // resets customer/card ref and rotates the checkout key
      loadData(); // reload catalog & shift stats
    } catch (e: any) {
      setCheckoutError(e.message || "Failed to complete transaction");
    } finally {
      submittingRef.current = false;
      setIsSubmittingCheckout(false);
    }
  };

  // Shift Register Actions
  const handleOpenShift = async () => {
    if (!(Number(openingFloatInput) >= 0)) { notify.error("Opening float cannot be negative — count the drawer cash"); return; }
    if (!cashierNameInput.trim()) { notify.error("Cashier name is required"); return; }
    try {
      setShiftSubmitting(true);
      const res = await fetch("/api/pos/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": shiftKeyRef.current },
        body: JSON.stringify({
          action: "open",
          cashierName: cashierNameInput,
          openingFloat: Number(openingFloatInput) || 0,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to open register");
      shiftKeyRef.current = newTxKey();
      setShowOpenShiftModal(false);
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setShiftSubmitting(false);
    }
  };

  const handleCashDrop = async () => {
    if (!(Number(dropAmount) > 0)) { notify.error("Cash drop amount must be above zero"); return; }
    if (!dropReason.trim()) { notify.error("Cash drop needs a reason"); return; }
    try {
      setShiftSubmitting(true);
      const res = await fetch("/api/pos/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": shiftKeyRef.current },
        body: JSON.stringify({
          action: "cash_drop",
          dropType,
          amount: Number(dropAmount) || 0,
          reason: dropReason,
          cashierName: activeSession?.cashierName || "Counter Cashier",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to record cash drop");
      shiftKeyRef.current = newTxKey();
      setShowCashDropModal(false);
      setDropAmount("");
      setDropReason("");
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setShiftSubmitting(false);
    }
  };

  const handleCloseShift = async () => {
    if (countedCashInput === "" || !(Number(countedCashInput) >= 0)) { notify.error("Enter the actual counted cash (blind count) before closing"); return; }
    try {
      setShiftSubmitting(true);
      const res = await fetch("/api/pos/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": shiftKeyRef.current },
        body: JSON.stringify({
          action: "close",
          closingCash: Number(countedCashInput) || 0,
          notes: closeShiftNotes,
          cashierName: activeSession?.cashierName || "Counter Cashier",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to close register");
      shiftKeyRef.current = newTxKey();
      setZReportData(data.zReport);
      setShowCloseShiftModal(false);
      setShowZReportModal(true); // actually show the Z report (M12)
      setCountedCashInput("");
      setCloseShiftNotes("");
      loadData();
    } catch (e: any) {
      notify.error(e.message);
    } finally {
      setShiftSubmitting(false);
    }
  };

  if (!posEnabled) {
    return (
      <div className="p-8 max-w-xl mx-auto text-center space-y-3 mt-16">
        <h3 className="text-lg font-bold text-zinc-900">Point of Sale is hidden</h3>
        <p className="text-xs text-zinc-500">Counter sales run through Estimates &amp; Quotations / Sales. An admin can re-enable POS in Settings → Accounting.</p>
        <a href="/estimates" className="inline-flex px-4 py-2 rounded-xl bg-[#0D7A5F] text-white text-xs font-bold">Open Estimates &amp; Quotations</a>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-[#18181B] flex flex-col font-sans pb-12">
      {/* ========================================================================= */}
      {/* 1. TOP STATUS & SHIFT REGISTER BAR */}
      {/* ========================================================================= */}
      <header className="bg-white border-b border-[#E4E4E7] sticky top-0 z-30 px-4 py-2.5 shadow-2xs">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-3">
          {/* Brand & Mode Switcher */}
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#0D7A5F] to-emerald-700 flex items-center justify-center text-white shadow-xs">
              <ShoppingBag className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold text-[#18181B] tracking-tight">
                  Enterprise POS Terminal
                </h1>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase bg-emerald-100 text-[#065F46] border border-emerald-200">
                  Live Counter
                </span>
              </div>
              <p className="text-[11px] text-[#71717A]">
                High-Speed Retail Checkout, Inventory Sync & GAAP Postings
              </p>
            </div>
          </div>

          {/* Center Tabs: Terminal vs History vs Shifts */}
          <div className="inline-flex rounded-xl border border-[#EDEDED] p-1 bg-[#F4F4F5] self-start md:self-auto">
            <button
              type="button"
              onClick={() => setActiveTab("terminal")}
              className={cn(
                "px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition",
                activeTab === "terminal"
                  ? "bg-white text-[#0D7A5F] shadow-xs"
                  : "text-[#71717A] hover:text-[#18181B]"
              )}
            >
              <ShoppingBag className="w-3.5 h-3.5" />
              Counter Terminal
            </button>
            <button
              type="button"
              onClick={() => { setActiveTab("history"); loadHistory(1, historyQ); }}
              className={cn(
                "px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition",
                activeTab === "history"
                  ? "bg-white text-[#0D7A5F] shadow-xs"
                  : "text-[#71717A] hover:text-[#18181B]"
              )}
            >
              <FileText className="w-3.5 h-3.5" />
              Sales & Receipts ({recentSales.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("shifts")}
              className={cn(
                "px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 transition",
                activeTab === "shifts"
                  ? "bg-white text-[#0D7A5F] shadow-xs"
                  : "text-[#71717A] hover:text-[#18181B]"
              )}
            >
              <Banknote className="w-3.5 h-3.5" />
              Shift Register (X/Z)
            </button>
          </div>

          {/* Right Shift Register Controls */}
          <div className="flex items-center gap-2">
            {activeSession ? (
              <div className="flex items-center gap-2">
                <div className="flex flex-col text-right leading-tight">
                  <span className="text-[10px] font-bold text-emerald-700 flex items-center justify-end gap-1">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
                    Shift #{activeSession.sessionNumber}
                  </span>
                  <span className="text-[11px] font-mono font-bold text-[#18181B]">
                    Drawer Cash: {formatCurrency(activeSession.expectedCash ?? activeSession.openingFloat)}
                  </span>
                </div>

                {canRegister && (<>
                <button
                  type="button"
                  onClick={() => setShowCashDropModal(true)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] transition inline-flex items-center gap-1"
                  title="Record drawer cash drop or petty payout"
                >
                  <DollarSign className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  Cash In / Out
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setCountedCashInput(""); setCloseShiftNotes(""); // blind count: never prefill expected (M12)
                    setShowCloseShiftModal(true);
                  }}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 transition inline-flex items-center gap-1"
                >
                  Close Shift (Z)
                </button>
                </>)}
                {!canRegister && (
                  <span className="text-[11px] text-[#71717A] italic">
                    Register controls need accounts.cashier_register
                  </span>
                )}
              </div>
            ) : canRegister ? (
              <button
                type="button"
                onClick={() => setShowOpenShiftModal(true)}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] hover:bg-[#0A634D] text-white shadow-xs transition inline-flex items-center gap-1.5"
              >
                <Banknote className="w-4 h-4" />
                Open Register Shift
              </button>
            ) : (
              <span className="text-[11px] font-semibold text-amber-700">
                Register closed — opening a shift needs accounts.cashier_register
              </span>
            )}

            <Link
              href="/accounts"
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-[#71717A] hover:text-[#18181B] hover:bg-[#F4F4F5] transition"
              title="Return to Accounts Suite"
            >
              Back to Accounts
            </Link>
          </div>
        </div>
      </header>

      {(loadError || taxLoadError) && (
        <div className="max-w-7xl mx-auto w-full px-4 pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-semibold text-rose-800" role="alert">
            <span>{[loadError, taxLoadError].filter(Boolean).join(" · ")}</span>
            <button type="button" onClick={() => loadData()} className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 hover:bg-rose-100 transition">Retry load</button>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 2. TAB CONTENT: TERMINAL (SPLIT VIEW: CATALOG + SHOPPING CART)            */}
      {/* ========================================================================= */}
      {activeTab === "terminal" && (
        <main className="max-w-7xl w-full mx-auto p-4 flex-1 flex flex-col lg:flex-row gap-4">
          {/* LEFT: PRODUCT CATALOG & BARCODE SEARCH */}
          <div className="flex-1 flex flex-col space-y-3 min-w-0">
            {/* Search Bar & Scanner */}
            <div className="bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-2xs space-y-2.5">
              <div className="relative">
                <Search className="w-4 h-4 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder="Scan barcode, SKU, or search product name... [Press F2]"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    e.preventDefault();
                    const q = searchQuery.trim().toLowerCase();
                    if (!q) return;
                    const exact = products.find((p) => p.sku.toLowerCase() === q);
                    if (exact) { addToCart(exact); setSearchQuery(""); }
                    else notify.error(`No product with SKU/barcode "${searchQuery.trim()}" — pick from the grid`);
                  }}
                  className="w-full pl-9 pr-20 py-2.5 bg-[#F9FAFB] border border-[#E4E4E7] focus:border-[#0D7A5F] focus:bg-white rounded-xl text-xs font-medium outline-hidden transition"
                />
                <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  <span className="text-[10px] font-mono font-bold text-[#A1A1AA] bg-white border border-[#E4E4E7] px-1.5 py-0.5 rounded">
                    F2
                  </span>
                </div>
              </div>

              {/* Category Pills */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-1 scrollbar-none">
                {categories.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    className={cn(
                      "px-2.5 py-1 rounded-lg text-xs font-bold whitespace-nowrap transition",
                      selectedCategory === cat
                        ? "bg-[#0D7A5F] text-white shadow-2xs"
                        : "bg-[#F4F4F5] text-[#71717A] hover:text-[#18181B] hover:bg-[#E4E4E7]"
                    )}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            {/* Product Cards Grid */}
            <div className="flex-1 bg-white rounded-xl border border-[#E4E4E7] p-3 shadow-2xs overflow-y-auto max-h-[calc(100vh-250px)]">
              {isLoading ? (
                <div className="py-16 text-center text-xs text-[#71717A]">
                  Loading live inventory catalog...
                </div>
              ) : filteredProducts.length === 0 ? (
                <div className="py-16 text-center space-y-2">
                  <p className="text-xs font-semibold text-[#71717A]">
                    No matching products found.
                  </p>
                  <p className="text-[11px] text-[#A1A1AA]">
                    Try searching for another term or selecting "ALL" categories.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-2.5">
                  {filteredProducts.map((prod) => {
                    const isSerialized = !!prod.isSerialized;
                    const noPrice = !(prod.unitPrice > 0);
                    const unsellable = isSerialized || noPrice;
                    const isOutOfStock = prod.stockQuantity <= 0;
                    const isLowStock = !isOutOfStock && prod.stockQuantity <= prod.reorderLevel;
                    const inCartItem = cart.find((c) => c.product.id === prod.id);

                    return (
                      <div
                        key={prod.id}
                        onClick={() => addToCart(prod)}
                        className={cn(
                          "relative p-3 rounded-xl border text-left flex flex-col justify-between transition group select-none",
                          isOutOfStock || unsellable
                            ? "bg-[#FAFAFA] border-[#EDEDED] opacity-60 cursor-not-allowed"
                            : "bg-white border-[#E4E4E7] hover:border-[#0D7A5F] hover:shadow-xs cursor-pointer active:scale-[0.98]"
                        )}
                      >
                        {inCartItem && (
                          <div className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-[#0D7A5F] text-white text-[11px] font-mono font-bold flex items-center justify-center shadow-xs">
                            {inCartItem.quantity}
                          </div>
                        )}

                        <div>
                          <div className="flex items-center justify-between gap-1 mb-1">
                            <span className="font-mono text-[10px] font-bold text-[#71717A] bg-[#F4F4F5] px-1.5 py-0.5 rounded">
                              {prod.sku}
                            </span>
                            <span
                              className={cn(
                                "text-[9px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded-full",
                                isSerialized || noPrice
                                  ? "bg-amber-100 text-amber-800"
                                  : isOutOfStock
                                  ? "bg-rose-100 text-rose-800"
                                  : isLowStock
                                  ? "bg-amber-100 text-amber-800"
                                  : "bg-emerald-50 text-emerald-700"
                              )}
                            >
                              {isSerialized ? "Serialized — AC Hub" : noPrice ? "No price — Price List" : isOutOfStock ? "Out of Stock" : `${prod.stockQuantity} ${prod.unit}`}
                            </span>
                          </div>

                          <h4 className="text-xs font-bold text-[#18181B] line-clamp-2 leading-snug group-hover:text-[#0D7A5F] transition">
                            {prod.name}
                          </h4>
                        </div>

                        <div className="mt-2.5 pt-2 border-t border-[#F4F4F5] flex items-center justify-between">
                          <span className="text-xs font-bold font-mono text-[#0D7A5F]">
                            {formatCurrency(prod.unitPrice)}
                          </span>
                          <span className="text-[10px] text-[#A1A1AA] uppercase">
                            /{prod.unit}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* RIGHT: SHOPPING CART & LIVE TOTALS */}
          <div className="w-full lg:w-[420px] flex flex-col space-y-3 shrink-0">
            <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-2xs p-3.5 flex flex-col h-full">
              {/* Customer Selector & Parked Carts */}
              <div className="pb-3 border-b border-[#E4E4E7] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-1.5">
                    <User className="w-3.5 h-3.5 text-[#0D7A5F]" />
                    Customer / Counter Sale
                  </span>

                  {heldCarts.length > 0 && (
                    <div className="flex items-center gap-1 text-[11px]">
                      <span className="text-[#A1A1AA]">Parked:</span>
                      {heldCarts.map((h) => (
                        <button
                          key={h.id}
                          type="button"
                          onClick={() => restoreHeldCart(h.id)}
                          className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-bold hover:bg-amber-200 transition"
                          title={`Resume ${h.customerName} (${h.heldAt})`}
                        >
                          {h.customerName.slice(0, 8)}..
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex gap-2">
                  <select
                    value={selectedCustomer.id || ""}
                    onChange={(e) => {
                      const cust = customers.find((c) => c.id === e.target.value);
                      if (cust) {
                        setSelectedCustomer({ id: cust.id, name: cust.name, phone: cust.phone || "" });
                      } else {
                        setSelectedCustomer({ name: "Walk-in Customer", phone: "" });
                      }
                    }}
                    className="flex-1 bg-[#F9FAFB] border border-[#E4E4E7] focus:border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs font-semibold"
                  >
                    <option value="">Walk-in Customer (Cash Counter)</option>
                    {customers.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.phone || "No Phone"})
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    onClick={holdCurrentCart}
                    disabled={cart.length === 0}
                    className="px-2 py-1.5 rounded-lg text-[11px] font-bold bg-[#F4F4F5] hover:bg-[#E4E4E7] disabled:opacity-50 text-[#18181B] transition inline-flex items-center gap-1 shrink-0"
                    title="Park / Hold current cart"
                  >
                    <PauseCircle className="w-3.5 h-3.5" />
                    Hold
                  </button>
                </div>
              </div>

              <input
                type="text"
                value={orderNotes}
                onChange={(e) => setOrderNotes(e.target.value)}
                placeholder="Order notes (optional, prints on receipt record)"
                className="w-full bg-[#F9FAFB] border border-[#E4E4E7] focus:border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs"
              />

              {/* Cart Items List */}
              <div className="flex-1 overflow-y-auto py-2.5 space-y-2 min-h-[220px] max-h-[340px]">
                {cart.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-center p-6 text-[#A1A1AA] space-y-2">
                    <ShoppingBag className="w-8 h-8 opacity-30 text-[#18181B]" />
                    <p className="text-xs font-semibold">Cart is currently empty.</p>
                    <p className="text-[11px]">Click items from catalog or scan barcode to add.</p>
                  </div>
                ) : (
                  cart.map((item) => {
                    const lineTotal = item.quantity * item.unitPrice - item.discount;
                    return (
                      <div
                        key={item.product.id}
                        className="p-2.5 rounded-xl bg-[#F9FAFB] border border-[#EDEDED] flex flex-col gap-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <span className="text-xs font-bold text-[#18181B] block truncate">
                              {item.product.name}
                            </span>
                            <span className="text-[10px] text-[#71717A] font-mono">
                              {item.product.sku} · {formatCurrency(item.unitPrice)}
                            </span>
                          </div>

                          <span className="font-mono font-bold text-xs text-[#18181B]">
                            {formatCurrency(Math.max(0, lineTotal))}
                          </span>
                        </div>

                        {/* Quantity Stepper & Remove */}
                        <div className="flex items-center justify-between pt-1 border-t border-[#EDEDED]/60">
                          <div className="flex items-center gap-1.5 bg-white border border-[#E4E4E7] rounded-lg p-0.5">
                            <button
                              type="button"
                              onClick={() => updateQuantity(item.product.id, Math.round((item.quantity - 1) * 100) / 100)}
                              className="w-5 h-5 flex items-center justify-center hover:bg-[#F4F4F5] rounded text-[#71717A]"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              max={item.product.stockQuantity}
                              value={qtyDraft[item.product.id] ?? item.quantity}
                              onChange={(e) => {
                                setQtyDraft((d) => ({ ...d, [item.product.id]: e.target.value }));
                                const v = Number(e.target.value);
                                if (e.target.value !== "" && Number.isFinite(v) && v > 0) updateQuantity(item.product.id, v);
                              }}
                              onBlur={() => setQtyDraft((d) => { const next = { ...d }; delete next[item.product.id]; return next; })}
                              className="w-12 text-center text-xs font-mono font-bold outline-hidden"
                            />
                            <button
                              type="button"
                              onClick={() => updateQuantity(item.product.id, Math.round((item.quantity + 1) * 100) / 100)}
                              disabled={item.quantity >= item.product.stockQuantity}
                              className="w-5 h-5 flex items-center justify-center hover:bg-[#F4F4F5] disabled:opacity-40 rounded text-[#71717A]"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>

                          <div className="flex items-center gap-2">
                            <label className="flex items-center gap-1 text-[10px] text-[#71717A]">
                              Disc
                              <input
                                type="number"
                                min="0"
                                step="any"
                                value={item.discount || ""}
                                placeholder="0"
                                onChange={(e) => updateItemDiscount(item.product.id, Number(e.target.value) || 0)}
                                className="w-16 bg-white border border-[#E4E4E7] rounded px-1.5 py-0.5 text-right font-mono text-[11px] font-bold outline-hidden"
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => removeFromCart(item.product.id)}
                              className="p-1 hover:bg-rose-50 text-rose-600 rounded transition"
                              title="Remove item"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Order Modifiers & Financial Summary */}
              <div className="pt-3 border-t border-[#E4E4E7] space-y-2.5">
                {/* Discount & Tax Row */}
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="flex items-center gap-1 bg-[#F9FAFB] border border-[#E4E4E7] rounded-lg px-2 py-1">
                    <span className="text-[11px] text-[#71717A]">Disc:</span>
                    <input
                      type="number"
                      min="0"
                      max={orderDiscountType === "percent" ? 100 : undefined}
                      step="any"
                      value={orderDiscountValue || ""}
                      onChange={(e) => {
                        const v = Number(e.target.value) || 0;
                        setOrderDiscountValue(orderDiscountType === "percent" ? Math.min(100, Math.max(0, v)) : Math.max(0, v));
                      }}
                      placeholder="0"
                      className="w-full bg-transparent text-right font-mono font-bold outline-hidden text-xs"
                    />
                    <button
                      type="button"
                      title="Switch discount type (value converts, never carries raw)"
                      onClick={() => {
                        // Convert the value so 500 PKR never becomes 500% (M13).
                        if (orderDiscountType === "fixed") {
                          setOrderDiscountValue(cartSubtotal > 0 ? Math.round((Math.min(orderDiscountValue, cartSubtotal) / cartSubtotal) * 10000) / 100 : 0);
                          setOrderDiscountType("percent");
                        } else {
                          setOrderDiscountValue(Math.round(((cartSubtotal * Math.min(100, orderDiscountValue)) / 100) * 100) / 100);
                          setOrderDiscountType("fixed");
                        }
                      }}
                      className="text-[10px] font-bold uppercase font-mono px-1 py-0.5 rounded bg-white border border-[#E4E4E7]"
                    >
                      {orderDiscountType === "percent" ? "%" : "PKR"}
                    </button>
                  </div>

                  {posTaxPolicy.mode !== "off" && (
                  <button
                    type="button"
                    disabled={posTaxPolicy.mode === "always"}
                    onClick={() => setApplyGstTax(!applyGstTax)}
                    title={posTaxPolicy.mode === "always" ? "Tax always applies (Settings > Taxes)" : !activeSalesTax ? "No active sales-tax rate configured in Settings > Taxes" : "Toggle tax for this sale"}
                    className={cn(
                      "flex items-center justify-between px-2.5 py-1 rounded-lg border text-xs font-semibold transition",
                      taxApplies && activeSalesTax
                        ? "bg-emerald-50 border-emerald-300 text-emerald-800"
                        : "bg-[#F9FAFB] border-[#E4E4E7] text-[#71717A]"
                    )}
                  >
                    <span>{activeSalesTax ? `${activeSalesTax.code} ${activeSalesTax.rate}%` : "Tax"}:</span>
                    <span className="font-mono font-bold">
                      {!activeSalesTax ? "No rate set" : taxApplies ? formatCurrency(taxAmount) : "Not charged"}
                    </span>
                  </button>
                  )}
                </div>

                {/* Subtotal, Discount & Grand Total Breakdown */}
                <div className="bg-[#F9FAFB] rounded-xl p-2.5 space-y-1 text-xs border border-[#EDEDED]">
                  <div className="flex justify-between text-[#71717A]">
                    <span>Subtotal (before discount):</span>
                    <span className="font-mono font-medium">{formatCurrency(cartSubtotal + itemsDiscountTotal)}</span>
                  </div>
                  {totalDiscount > 0 && (
                    <div className="flex justify-between text-rose-600 font-medium">
                      <span>Total Discount:</span>
                      <span className="font-mono">-{formatCurrency(totalDiscount)}</span>
                    </div>
                  )}
                  {taxApplies && taxAmount > 0 && (
                    <div className="flex justify-between text-emerald-700 font-medium">
                      <span>{activeSalesTax?.name || "Sales Tax"} ({Number(activeSalesTax?.rate) || 0}%{posTaxPolicy.pricesIncludeTax ? ", included" : ""}):</span>
                      <span className="font-mono">{posTaxPolicy.pricesIncludeTax ? "" : "+"}{formatCurrency(taxAmount)}</span>
                    </div>
                  )}

                  <div className="pt-1.5 border-t border-[#E4E4E7] flex items-baseline justify-between">
                    <span className="font-bold text-[#18181B] text-sm">Grand Total:</span>
                    <span className="font-mono font-black text-xl text-[#0D7A5F]">
                      {formatCurrency(grandTotal)}
                    </span>
                  </div>
                </div>

                {/* Actions Bar */}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={clearCart}
                    disabled={cart.length === 0}
                    className="px-3 py-2.5 rounded-xl border border-[#E4E4E7] hover:bg-[#F4F4F5] disabled:opacity-40 text-xs font-bold text-[#71717A] transition"
                  >
                    Clear
                  </button>

                  <button
                    type="button"
                    onClick={handleOpenCheckout}
                    disabled={cart.length === 0 || !canCheckout || !activeSession}
                    title={!canCheckout ? "Checkout needs the pos.sale permission" : !activeSession ? "No sale on a closed register — open the shift first" : undefined}
                    className="flex-1 py-3 px-4 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-40 text-white font-black text-sm shadow-md hover:shadow-lg transition flex items-center justify-center gap-2"
                  >
                    <Banknote className="w-5 h-5" />
                    Pay / Charge {formatCurrency(grandTotal)} [F12]
                  </button>
                </div>
                {(!canCheckout || !activeSession) && (
                  <p className="mt-2 text-[11px] font-semibold text-amber-700">
                    {!canCheckout
                      ? "Checkout is disabled: it needs the pos.sale permission."
                      : canRegister
                        ? "Checkout is disabled: no sale on a closed register — open the register shift first (top right)."
                        : "Checkout is disabled: no sale on a closed register — a cashier with accounts.cashier_register must open the shift first."}
                  </p>
                )}
              </div>
            </div>
          </div>
        </main>
      )}

      {/* ========================================================================= */}
      {/* 3. TAB CONTENT: SALES HISTORY & RECEIPT REPRINTS                          */}
      {/* ========================================================================= */}
      {activeTab === "history" && (
        <div className="max-w-7xl mx-auto w-full p-4 space-y-4">
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E4E4E7] flex flex-col md:flex-row md:items-center justify-between gap-3 bg-[#FAFAFA]">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#18181B]">
                  POS Counter Sales Register & Receipt Archive
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Every counter sale is synced live with inventory deductions and balanced double-entry accounting.
                </p>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={historyQ}
                  onChange={(e) => setHistoryQ(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") loadHistory(1, historyQ); }}
                  placeholder="Search receipt / customer / phone…"
                  className="bg-white border border-[#E4E4E7] focus:border-[#0D7A5F] rounded-lg px-2.5 py-1.5 text-xs font-medium outline-hidden"
                />
                <button type="button" onClick={() => loadHistory(1, historyQ)} className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] text-white hover:bg-[#0A634D] transition">Search</button>
                <div className="text-xs font-mono font-bold text-[#0D7A5F] bg-white border border-[#E4E4E7] px-3 py-1.5 rounded-lg">
                  {historyTotal === null ? `Latest ${recentSales.length} sales` : `${historyTotal} sales · page ${historyPage}`}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-2.5 px-4">Receipt #</th>
                    <th className="py-2.5 px-4">Date & Time</th>
                    <th className="py-2.5 px-4">Customer</th>
                    <th className="py-2.5 px-4">Items Sold</th>
                    <th className="py-2.5 px-3 text-center">Payment</th>
                    <th className="py-2.5 px-4 text-right">Total Amount</th>
                    <th className="py-2.5 px-4 text-center">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {historyLoading ? (
                    <tr><td colSpan={7} className="py-8 text-center text-[#71717A]">Loading sales history…</td></tr>
                  ) : historyError ? (
                    <tr><td colSpan={7} className="py-8 text-center font-semibold text-rose-700">{historyError} — this is not an empty archive. <button type="button" className="underline" onClick={() => loadHistory(historyPage, historyQ)}>Retry</button></td></tr>
                  ) : recentSales.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-[#71717A]">
                        {historyQ ? "No sales match that search." : "No counter sales recorded yet."}
                      </td>
                    </tr>
                  ) : (
                    recentSales.map((sale) => (
                      <tr key={sale.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="py-3 px-4 font-mono font-bold text-[#0D7A5F]">
                          {sale.saleNumber}
                        </td>
                        <td className="py-3 px-4 text-[#71717A] font-mono text-[11px]">
                          {formatDateTime(sale.createdAt)}
                        </td>
                        <td className="py-3 px-4 font-medium text-[#18181B]">
                          {sale.customerName}
                          {sale.customerPhone && (
                            <span className="block text-[10px] text-[#71717A] font-mono">
                              {sale.customerPhone}
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-4">
                          <div className="space-y-0.5">
                            {sale.items?.map((it: any, idx: number) => (
                              <div key={idx} className="text-[11px]">
                                <span className="font-semibold text-[#18181B]">
                                  {it.quantity}x {it.product?.name || "Item"}
                                </span>{" "}
                                <span className="text-[#71717A]">@ {formatCurrency(it.unitPrice)}</span>
                              </div>
                            ))}
                          </div>
                        </td>
                        <td className="py-3 px-3 text-center">
                          <span className="capitalize px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#F4F4F5] text-[#18181B] border border-[#E4E4E7]">
                            {sale.paymentMethod}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-[#18181B]">
                          {formatCurrency(sale.totalAmount)}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <button
                            type="button"
                            onClick={() => {
                              setCompletedSale(sale);
                              setShowReceiptModal(true);
                            }}
                            className="px-2 py-1 rounded bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] font-bold text-[11px] inline-flex items-center gap-1 transition"
                          >
                            <Printer className="w-3.5 h-3.5 text-[#0D7A5F]" />
                            Reprint Receipt
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            {historyTotal !== null && historyTotal > 25 && (
              <div className="flex items-center gap-2 px-5 py-3 border-t border-[#E4E4E7] text-xs">
                <button type="button" disabled={historyPage <= 1 || historyLoading} onClick={() => loadHistory(historyPage - 1, historyQ)} className="px-2.5 py-1.5 rounded-lg border border-[#E4E4E7] font-bold disabled:opacity-40 hover:bg-[#F4F4F5] transition">← Prev</button>
                <span className="text-[#71717A]">Page {historyPage} of {Math.max(1, Math.ceil(historyTotal / 25))} · showing {(historyPage - 1) * 25 + 1}–{Math.min(historyTotal, historyPage * 25)} of {historyTotal}</span>
                <button type="button" disabled={historyPage >= Math.ceil(historyTotal / 25) || historyLoading} onClick={() => loadHistory(historyPage + 1, historyQ)} className="px-2.5 py-1.5 rounded-lg border border-[#E4E4E7] font-bold disabled:opacity-40 hover:bg-[#F4F4F5] transition">Next →</button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 4. TAB CONTENT: SHIFT REGISTER & CASH DRAWER SESSIONS (X & Z REPORTS)    */}
      {/* ========================================================================= */}
      {activeTab === "shifts" && (
        <div className="max-w-7xl mx-auto w-full p-4 space-y-4">
          {/* Active Shift Card */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#E4E4E7]">
              <div>
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#18181B] flex items-center gap-2">
                  <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                  Active Cash Drawer Register Session
                </h3>
                <p className="text-[11px] text-[#71717A]">
                  Track float opening, counter sales, drawer drops, and end-of-shift reconciliation (X/Z Reports).
                </p>
              </div>

              {activeSession ? (
                canRegister ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowCashDropModal(true)}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] transition"
                  >
                    + Cash In / Out Drop
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCountedCashInput(""); setCloseShiftNotes(""); // blind count: never prefill expected (M12)
                      setShowCloseShiftModal(true);
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold bg-rose-600 hover:bg-rose-700 text-white shadow-xs transition"
                  >
                    End Shift & Print Z-Report
                  </button>
                </div>
                ) : (
                  <span className="text-[11px] text-[#71717A] italic">
                    Cash drops and Z-close need the accounts.cashier_register permission.
                  </span>
                )
              ) : canRegister ? (
                <button
                  type="button"
                  onClick={() => setShowOpenShiftModal(true)}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-[#0D7A5F] hover:bg-[#0A634D] text-white shadow-xs transition"
                >
                  Open New Shift Register
                </button>
              ) : (
                <span className="text-[11px] text-[#71717A] italic">
                  Opening a shift needs the accounts.cashier_register permission.
                </span>
              )}
            </div>

            {activeSession ? (
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
                <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EDEDED]">
                  <span className="text-[10px] text-[#71717A] uppercase font-bold block">Session #</span>
                  <span className="text-sm font-mono font-bold text-[#0D7A5F] block mt-0.5">
                    {activeSession.sessionNumber}
                  </span>
                  <span className="text-[10px] text-[#71717A]">{activeSession.cashierName}</span>
                </div>

                <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EDEDED]">
                  <span className="text-[10px] text-[#71717A] uppercase font-bold block">Opening Float</span>
                  <span className="text-sm font-mono font-bold text-[#18181B] block mt-0.5">
                    {formatCurrency(activeSession.openingFloat)}
                  </span>
                  <span className="text-[10px] text-[#71717A]">Cash Drawer Start</span>
                </div>

                <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EDEDED]">
                  <span className="text-[10px] text-[#71717A] uppercase font-bold block">Total POS Sales</span>
                  <span className="text-sm font-mono font-bold text-[#18181B] block mt-0.5">
                    {formatCurrency(activeSession.totalSalesAmount)}
                  </span>
                  <span className="text-[10px] text-emerald-700 font-semibold">{activeSession.totalSalesCount} Receipts</span>
                </div>

                <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EDEDED]">
                  <span className="text-[10px] text-[#71717A] uppercase font-bold block">Cash Collected</span>
                  <span className="text-sm font-mono font-bold text-emerald-700 block mt-0.5">
                    {formatCurrency(activeSession.cashSalesAmount)}
                  </span>
                  <span className="text-[10px] text-[#71717A]">In-Drawer Cash</span>
                </div>

                <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EDEDED]">
                  <span className="text-[10px] text-[#71717A] uppercase font-bold block">Cash Drops / Out</span>
                  <span className="text-sm font-mono font-bold text-rose-600 block mt-0.5">
                    -{formatCurrency(activeSession.cashOutTotal)}
                  </span>
                  <span className="text-[10px] text-emerald-700">+{formatCurrency(activeSession.cashInTotal)} In</span>
                </div>

                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                  <span className="text-[10px] text-emerald-900 uppercase font-bold block">Expected Drawer Cash</span>
                  <span className="text-base font-mono font-black text-emerald-800 block mt-0.5">
                    {formatCurrency(activeSession.expectedCash ?? activeSession.openingFloat)}
                  </span>
                  <span className="text-[10px] text-emerald-700">Must Count At Close</span>
                </div>
              </div>
            ) : (
              <div className="p-6 text-center text-xs text-[#71717A] bg-[#F9FAFB] rounded-xl border border-dashed border-[#E4E4E7] space-y-1">
                <p className="font-bold text-[#18181B]">No register shift is currently open.</p>
                <p>{canRegister ? <>Click &quot;Open New Shift Register&quot; to record opening cash float and start taking sales.</> : "A cashier with the accounts.cashier_register permission must open the shift before sales can start."}</p>
              </div>
            )}
          </div>

          {/* Past Sessions History Table */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7]">
              <h4 className="text-xs font-bold uppercase tracking-wider text-[#18181B]">
                Closed Shifts & Z-Report Reconciliations
              </h4>
              <p className="text-[11px] text-[#71717A]">Latest {pastSessions.length} sessions{canRegister ? "" : " — past shifts need accounts.cashier_register"}.</p>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-2.5 px-4">Session #</th>
                    <th className="py-2.5 px-4">Cashier</th>
                    <th className="py-2.5 px-4">Opened / Closed</th>
                    <th className="py-2.5 px-4 text-right">Float</th>
                    <th className="py-2.5 px-4 text-right">Total Sales</th>
                    <th className="py-2.5 px-4 text-right">Counted Cash</th>
                    <th className="py-2.5 px-4 text-right">Discrepancy</th>
                    <th className="py-2.5 px-3 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7]">
                  {isLoading ? (
                    <tr><td colSpan={8} className="py-8 text-center text-[#71717A]">Loading shift sessions…</td></tr>
                  ) : pastSessions.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-[#71717A]">
                        {canRegister ? "No shift sessions logged yet." : "Past shifts are visible with the accounts.cashier_register permission."}
                      </td>
                    </tr>
                  ) : (
                    pastSessions.map((sess) => (
                      <tr key={sess.id} className="hover:bg-[#F9FAFB] transition">
                        <td className="py-3 px-4 font-mono font-bold text-[#18181B]">
                          {sess.sessionNumber}
                        </td>
                        <td className="py-3 px-4 font-medium">{sess.cashierName}</td>
                        <td className="py-3 px-4 text-[11px] text-[#71717A]">
                          <div>In: {formatDateTime(sess.openedAt)}</div>
                          {sess.closedAt && (
                            <div className="text-[#A1A1AA]">Out: {formatDateTime(sess.closedAt)}</div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-mono">
                          {formatCurrency(sess.openingFloat)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold text-[#0D7A5F]">
                          {formatCurrency(sess.totalSalesAmount)}
                          <span className="block text-[10px] text-[#71717A] font-normal">
                            ({sess.totalSalesCount} sales)
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold">
                          {sess.closingCash !== null ? formatCurrency(sess.closingCash) : "—"}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-bold">
                          {sess.discrepancy !== null ? (
                            <span
                              className={cn(
                                sess.discrepancy === 0
                                  ? "text-emerald-700"
                                  : sess.discrepancy > 0
                                  ? "text-blue-700"
                                  : "text-rose-600"
                              )}
                            >
                              {sess.discrepancy > 0 ? "+" : ""}
                              {formatCurrency(sess.discrepancy)}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="py-3 px-3 text-center">
                          <span
                            className={cn(
                              "px-2 py-0.5 rounded-full text-[10px] font-bold uppercase",
                              sess.status === "open"
                                ? "bg-emerald-100 text-emerald-800 border border-emerald-200"
                                : "bg-[#F4F4F5] text-[#71717A] border border-[#E4E4E7]"
                            )}
                          >
                            {sess.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 5. MULTI-TENDER PAYMENT CHECKOUT MODAL                                    */}
      {/* ========================================================================= */}
      {showCheckoutModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-lg w-full overflow-y-auto max-h-[92vh] animate-in fade-in zoom-in-95 duration-150">
            {/* Modal Header */}
            <div className="p-4 bg-gradient-to-r from-[#0D7A5F] to-emerald-800 text-white flex items-center justify-between">
              <div>
                <span className="text-[10px] font-bold uppercase tracking-widest text-emerald-200">
                  Payment Checkout
                </span>
                <h3 className="text-base font-bold">Complete Sale & Multi-Tender</h3>
              </div>
              <button
                type="button"
                disabled={isSubmittingCheckout}
                onClick={() => { if (!submittingRef.current) setShowCheckoutModal(false); }}
                className="p-1 rounded-lg hover:bg-white/20 disabled:opacity-40 text-white transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              {/* Grand Total Display */}
              <div className="bg-[#F9FAFB] rounded-xl p-3.5 border border-[#EDEDED] flex items-center justify-between">
                <div>
                  <span className="text-[11px] text-[#71717A] block">Total Amount Payable</span>
                  <span className="text-2xl font-black font-mono text-[#0D7A5F]">
                    {formatCurrency(grandTotal)}
                  </span>
                </div>
                <div className="text-right text-[11px] text-[#71717A]">
                  <div>Customer: <strong className="text-[#18181B]">{selectedCustomer.name}</strong></div>
                  <div>Items: <strong>{cart.length} lines</strong></div>
                </div>
              </div>

              {/* Payment Method Selector Tabs */}
              <div className="grid gap-1.5 p-1 bg-[#F4F4F5] rounded-xl" style={{ gridTemplateColumns: `repeat(${Math.max(1, configuredPaymentTabs.length || 5)}, minmax(0, 1fr))` }}>
                {(configuredPaymentTabs.length ? configuredPaymentTabs : [
                  { id: "cash", label: "Cash", icon: Banknote },
                  { id: "card", label: "Card", icon: CreditCard },
                  { id: "transfer", label: "Bank", icon: Building2 },
                  { id: "credit", label: "Credit", icon: User },
                  { id: "split", label: "Split", icon: SlidersHorizontal },
                ]).map((tab: any) => {
                  const Icon = tab.icon;
                  const isSel = paymentMethod === tab.id;
                  const creditBlocked = tab.id === "credit" && !selectedCustomer.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      disabled={creditBlocked}
                      title={creditBlocked ? "Credit needs a registered customer — select one in the cart" : undefined}
                      onClick={() => setPaymentMethod(tab.id as any)}
                      className={cn(
                        "py-2 rounded-lg text-xs font-bold flex flex-col items-center gap-1 transition",
                        isSel
                          ? "bg-white text-[#0D7A5F] shadow-xs"
                          : "text-[#71717A] hover:text-[#18181B]",
                        creditBlocked && "opacity-40 cursor-not-allowed"
                      )}
                    >
                      <Icon className="w-4 h-4" />
                      {tab.label}
                    </button>
                  );
                })}
              </div>

              {/* CASH TENDER SECTION */}
              {paymentMethod === "cash" && (
                <div className="space-y-3">
                  <div>
                    <label className="text-xs font-semibold text-[#71717A] block mb-1">
                      Amount Tendered by Customer (PKR):
                    </label>
                    <input
                      type="number"
                      step="1"
                      value={amountTendered}
                      onChange={(e) => setAmountTendered(e.target.value)}
                      className="w-full bg-[#F9FAFB] border border-[#D4D4D8] focus:border-[#0D7A5F] focus:bg-white rounded-xl p-3 text-lg font-mono font-bold outline-hidden transition"
                    />
                  </div>

                  {/* Fast Cash Tender Buttons */}
                  <div className="grid grid-cols-4 gap-1.5">
                    {[
                      { label: "Exact", val: grandTotal },
                      { label: "500", val: 500 },
                      { label: "1,000", val: 1000 },
                      { label: "2,000", val: 2000 },
                      { label: "5,000", val: 5000 },
                      { label: "10,000", val: 10000 },
                    ].map((btn, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setAmountTendered(String(btn.val))}
                        className="py-1.5 text-xs font-mono font-bold bg-[#F4F4F5] hover:bg-[#E4E4E7] text-[#18181B] rounded-lg transition"
                      >
                        {btn.label === "Exact" ? "Exact" : `Rs. ${btn.label}`}
                      </button>
                    ))}
                  </div>

                  {/* Change Due Display */}
                  <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-200 flex items-center justify-between">
                    <span className="text-xs font-bold text-emerald-900">Change Due to Customer:</span>
                    <span className="text-xl font-mono font-black text-[#065F46]">
                      {formatCurrency(changeDue)}
                    </span>
                  </div>
                </div>
              )}

              {/* CARD / POS TERMINAL SECTION */}
              {paymentMethod === "card" && (
                <div className="space-y-3">
                  <div className="p-3 bg-blue-50 rounded-xl border border-blue-200 text-xs text-blue-900">
                    Swipe or tap card on countertop POS terminal. Once approved, enter transaction approval code below.
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#71717A] block mb-1">
                      Card Approval / Auth Code:
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. AUTH-982341 (required)"
                      value={cardApprovalRef}
                      onChange={(e) => setCardApprovalRef(e.target.value)}
                      className="w-full bg-[#F9FAFB] border border-[#D4D4D8] focus:border-[#0D7A5F] rounded-xl p-2.5 text-xs font-mono font-bold outline-hidden"
                    />
                  </div>
                </div>
              )}

              {/* BANK TRANSFER SECTION */}
              {paymentMethod === "transfer" && (
                <div className="space-y-3 text-xs">
                  <div className="p-3 bg-purple-50 rounded-xl border border-purple-200 text-purple-950">
                    Direct transfer to <strong>{defaultBank?.name || "the configured operating bank account"}</strong>
                    {defaultBank?.accountNumberMasked ? ` · ${defaultBank.accountNumberMasked}` : ""}.
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-[#71717A] block mb-1">
                      Bank Reference / Transaction ID:
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. TRX-20260909-001 (required)"
                      value={cardApprovalRef}
                      onChange={(e) => setCardApprovalRef(e.target.value)}
                      className="w-full bg-[#F9FAFB] border border-[#D4D4D8] focus:border-[#0D7A5F] rounded-xl p-2.5 text-xs font-mono font-bold outline-hidden"
                    />
                  </div>
                </div>
              )}

              {/* CUSTOMER ACCOUNT (CREDIT / KHATA) */}
              {paymentMethod === "credit" && (
                <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 text-xs text-amber-950 space-y-1">
                  <p className="font-bold">On-Account / Khata Credit Sale</p>
                  {selectedCustomer.id ? (
                  <p>
                    Amount of {formatCurrency(grandTotal)} will be charged to{" "}
                    <strong>{selectedCustomer.name}</strong> under Trade Receivables (1100).
                  </p>
                  ) : (
                  <p className="font-semibold text-rose-700">Credit needs a registered customer — close this, select the customer in the cart, then check out. Walk-in cannot take credit.</p>
                  )}
                </div>
              )}

              {/* SPLIT PAYMENT (CASH + CARD) */}
              {paymentMethod === "split" && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs font-semibold text-[#71717A] block mb-1">
                        Cash Portion (PKR):
                      </label>
                      <input
                        type="number"
                        value={splitCashAmount}
                        onChange={(e) => {
                          setSplitCashAmount(e.target.value);
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) setSplitCardAmount(String(Math.round((grandTotal - v) * 100) / 100));
                        }}
                        className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs font-mono font-bold outline-hidden"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-semibold text-[#71717A] block mb-1">
                        Card Portion (PKR):
                      </label>
                      <input
                        type="number"
                        value={splitCardAmount}
                        onChange={(e) => {
                          setSplitCardAmount(e.target.value);
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) setSplitCashAmount(String(Math.round((grandTotal - v) * 100) / 100));
                        }}
                        className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs font-mono font-bold outline-hidden"
                      />
                    </div>
                  </div>
                </div>
              )}

              {checkoutError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-semibold flex items-center gap-1.5">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{checkoutError}</span>
                </div>
              )}

              {/* Action Buttons */}
              <div className="flex gap-2 pt-2 border-t border-[#E4E4E7]">
                <button
                  type="button"
                  disabled={isSubmittingCheckout}
                  onClick={() => { if (!submittingRef.current) setShowCheckoutModal(false); }}
                  className="px-4 py-2.5 rounded-xl border border-[#E4E4E7] text-xs font-bold text-[#71717A] hover:bg-[#F4F4F5] disabled:opacity-40 transition"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleCompleteCheckout}
                  disabled={isSubmittingCheckout}
                  className="flex-1 py-2.5 px-4 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 text-white font-bold text-xs shadow-md transition flex items-center justify-center gap-1.5"
                >
                  {isSubmittingCheckout ? "Processing Transaction..." : "Complete Sale & Print Receipt"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 6. 80MM THERMAL RECEIPT MODAL & PRINTER VIEW                              */}
      {/* ========================================================================= */}
      {showReceiptModal && completedSale && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-sm w-full overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            {/* Modal Controls */}
            <div className="p-3 bg-[#FAFAFA] border-b border-[#E4E4E7] flex items-center justify-between print:hidden">
              <span className="text-xs font-bold text-[#18181B] flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-[#0D7A5F]" />
                Transaction Completed
              </span>
              <button
                type="button"
                onClick={() => setShowReceiptModal(false)}
                className="p-1 text-[#71717A] hover:text-[#18181B]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* 80mm Thermal Receipt Layout */}
            <div id="thermal-receipt" className="p-5 font-mono text-xs text-[#18181B] space-y-3 bg-white">
              {/* Header */}
              <div className="text-center space-y-0.5 border-b border-dashed border-[#A1A1AA] pb-3">
                <h2 className="text-sm font-black uppercase tracking-wider text-[#18181B]">
                  {legalName}
                </h2>
                {profile.email && <p className="text-[10px] text-[#71717A]">{profile.email}</p>}
                {(profile.phone || profile.ntnNumber) && (
                  <p className="text-[10px] text-[#71717A]">
                    {[profile.phone ? `Phone: ${profile.phone}` : "", profile.ntnNumber ? `NTN: ${profile.ntnNumber}` : ""].filter(Boolean).join(" | ")}
                  </p>
                )}
                {profile.addressText && <p className="text-[10px] text-[#71717A]">{profile.addressText}</p>}
              </div>

              {/* Receipt Meta */}
              <div className="text-[10px] space-y-0.5 border-b border-dashed border-[#A1A1AA] pb-2">
                <div className="flex justify-between">
                  <span>Receipt #:</span>
                  <span className="font-bold">{completedSale.saleNumber}</span>
                </div>
                <div className="flex justify-between">
                  <span>Date:</span>
                  <span>{formatDateTime(completedSale.createdAt)}</span>
                </div>
                <div className="flex justify-between">
                  <span>Cashier:</span>
                  <span>{completedSale.cashierName || defaultCashierName}</span>
                </div>
                <div className="flex justify-between">
                  <span>Customer:</span>
                  <span className="font-semibold">{completedSale.customerName}</span>
                </div>
              </div>

              {/* Items Table */}
              <div className="border-b border-dashed border-[#A1A1AA] pb-2 space-y-1">
                <div className="flex justify-between font-bold text-[10px] uppercase text-[#71717A]">
                  <span>Item</span>
                  <span>Total</span>
                </div>
                {completedSale.items?.map((it: any, i: number) => (
                  <div key={i} className="text-[11px] leading-tight">
                    <div className="flex justify-between">
                      <span className="font-bold">{it.product?.name || "Part"}</span>
                      <span>{formatCurrency(it.quantity * it.unitPrice - (Number(it.discountAmount) || 0))}</span>
                    </div>
                    <div className="text-[10px] text-[#71717A]">
                      {it.quantity} x {formatCurrency(it.unitPrice)}
                      {Number(it.discountAmount) > 0 && (
                        <span className="text-rose-600"> — discount -{formatCurrency(it.discountAmount)}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* Totals Breakdown — the sale's own stored figures (M11) */}
              <div className="text-[11px] space-y-0.5 border-b border-dashed border-[#A1A1AA] pb-2">
                <div className="flex justify-between text-[#71717A]">
                  <span>Subtotal:</span>
                  <span>{formatCurrency((completedSale.items || []).reduce((sum: number, it: any) => sum + it.quantity * it.unitPrice, 0) || completedSale.subtotal || completedSale.totalAmount)}</span>
                </div>
                {completedSale.discountAmount > 0 && (
                  <div className="flex justify-between text-rose-600">
                    <span>Discount:</span>
                    <span>-{formatCurrency(completedSale.discountAmount)}</span>
                  </div>
                )}
                {completedSale.taxAmount > 0 && (
                  <div className="flex justify-between text-emerald-700">
                    <span>Sales Tax{completedSale.taxInclusive ? " (included)" : ""}:</span>
                    <span>{completedSale.taxInclusive ? "" : "+"}{formatCurrency(completedSale.taxAmount)}</span>
                  </div>
                )}
                <div className="flex justify-between font-black text-sm pt-1 text-[#18181B]">
                  <span>TOTAL NET:</span>
                  <span>{formatCurrency(completedSale.totalAmount)}</span>
                </div>
              </div>

              {/* Tendered & Change — only where cash actually moved (M11) */}
              <div className="text-[10px] space-y-0.5 border-b border-dashed border-[#A1A1AA] pb-2">
                <div className="flex justify-between">
                  <span>Paid via:</span>
                  <span className="uppercase font-bold">{completedSale.paymentMethod}</span>
                </div>
                {(completedSale.paymentMethod === "cash" || completedSale.paymentMethod === "split") && (
                  <>
                    <div className="flex justify-between">
                      <span>{completedSale.paymentMethod === "split" ? "Cash Portion:" : "Amount Tendered:"}</span>
                      <span>{formatCurrency(completedSale.amountTendered ?? completedSale.totalAmount)}</span>
                    </div>
                    <div className="flex justify-between font-bold">
                      <span>Change Returned:</span>
                      <span>{formatCurrency(completedSale.changeGiven || 0)}</span>
                    </div>
                  </>
                )}
                {completedSale.paymentMethod === "credit" && (
                  <div className="flex justify-between font-bold text-rose-700">
                    <span>Balance Due (khata):</span>
                    <span>{formatCurrency(completedSale.balanceDue ?? completedSale.totalAmount)}</span>
                  </div>
                )}
                {completedSale.balanceDue > 0 && completedSale.paymentMethod !== "credit" && (
                  <div className="flex justify-between font-bold text-rose-700">
                    <span>Balance Due:</span>
                    <span>{formatCurrency(completedSale.balanceDue)}</span>
                  </div>
                )}
              </div>

              {/* Barcode representation & Footer policy */}
              <div className="text-center space-y-1 pt-1 text-[9px] text-[#71717A]">
                <p className="font-mono font-bold tracking-widest">{completedSale.saleNumber}</p>
                <p>Thank you for your business!</p>
                <p>Please keep this receipt for returns / warranty claims.</p>
              </div>
            </div>

            {/* Print & Next Sale Buttons */}
            <div className="p-3 bg-[#FAFAFA] border-t border-[#E4E4E7] flex gap-2 print:hidden">
              <button
                type="button"
                onClick={() => {
                  const node = document.getElementById("thermal-receipt");
                  const w = window.open("", "_blank", "width=420,height=800");
                  if (!node || !w) { notify.error("Allow pop-ups for this site to print the receipt"); return; }
                  w.document.write(`<html><head><title>Receipt ${completedSale.saleNumber}</title><style>@page{size:80mm auto;margin:4mm}body{font-family:monospace;font-size:12px;width:72mm;margin:0 auto;color:#111}div{display:block}.flex{display:flex;justify-content:space-between}.text-center{text-align:center}.font-bold,.font-black{font-weight:700}.border-b{border-bottom:1px dashed #999;padding-bottom:6px;margin-bottom:6px}</style></head><body>${node.innerHTML}<script>window.print()</script></body></html>`);
                  w.document.close();
                }}
                className="flex-1 py-2.5 px-3 rounded-xl bg-[#18181B] hover:bg-black text-white font-bold text-xs inline-flex items-center justify-center gap-1.5 transition"
              >
                <Printer className="w-4 h-4" />
                Print 80mm Receipt
              </button>
              <button
                type="button"
                onClick={() => setShowReceiptModal(false)}
                className="py-2.5 px-4 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs transition"
              >
                + Next Sale
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 7. OPEN REGISTER SHIFT MODAL                                              */}
      {/* ========================================================================= */}
      {showOpenShiftModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-sm w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5">
                <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                Open Cash Register Shift
              </h3>
              <button onClick={() => setShowOpenShiftModal(false)} className="text-[#71717A]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="text-[#71717A] font-semibold block mb-1">Cashier / Operator Name:</label>
                <input
                  type="text"
                  value={cashierNameInput}
                  onChange={(e) => setCashierNameInput(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 font-semibold text-xs outline-hidden"
                />
              </div>

              <div>
                <label className="text-[#71717A] font-semibold block mb-1">
                  Opening Cash Float in Drawer (PKR):
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={openingFloatInput}
                  onChange={(e) => setOpeningFloatInput(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 font-mono font-bold text-base outline-hidden"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setShowOpenShiftModal(false)}
                className="px-3 py-2 rounded-xl border border-[#E4E4E7] text-xs font-semibold text-[#71717A]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleOpenShift}
                disabled={shiftSubmitting}
                className="flex-1 py-2 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs shadow-xs"
              >
                {shiftSubmitting ? "Opening..." : "Confirm & Open Register"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 8. DRAWER CASH IN / CASH OUT MODAL                                        */}
      {/* ========================================================================= */}
      {showCashDropModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-sm w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5">
                <DollarSign className="w-4 h-4 text-[#0D7A5F]" />
                Cash Drawer Drop / Payout
              </h3>
              <button onClick={() => setShowCashDropModal(false)} className="text-[#71717A]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setDropType("cash_out")}
                  className={cn(
                    "py-2 rounded-xl text-xs font-bold border transition",
                    dropType === "cash_out"
                      ? "bg-rose-50 border-rose-300 text-rose-800"
                      : "bg-[#F4F4F5] border-[#E4E4E7] text-[#71717A]"
                  )}
                >
                  Cash Out (Drop/Payout)
                </button>
                <button
                  type="button"
                  onClick={() => setDropType("cash_in")}
                  className={cn(
                    "py-2 rounded-xl text-xs font-bold border transition",
                    dropType === "cash_in"
                      ? "bg-emerald-50 border-emerald-300 text-emerald-800"
                      : "bg-[#F4F4F5] border-[#E4E4E7] text-[#71717A]"
                  )}
                >
                  Cash In (Deposit)
                </button>
              </div>

              <div>
                <label className="text-[#71717A] font-semibold block mb-1">Amount (PKR):</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  placeholder="e.g. 1000"
                  value={dropAmount}
                  onChange={(e) => setDropAmount(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 font-mono font-bold text-sm outline-hidden"
                />
              </div>

              <div>
                <label className="text-[#71717A] font-semibold block mb-1">Reason / Note:</label>
                <input
                  type="text"
                  placeholder="e.g. Paid courier or mid-day safe drop"
                  value={dropReason}
                  onChange={(e) => setDropReason(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs outline-hidden"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setShowCashDropModal(false)}
                className="px-3 py-2 rounded-xl border border-[#E4E4E7] text-xs font-semibold text-[#71717A]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCashDrop}
                disabled={shiftSubmitting || !(Number(dropAmount) > 0) || !dropReason.trim()}
                className="flex-1 py-2 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] disabled:opacity-50 text-white font-bold text-xs shadow-xs"
              >
                {shiftSubmitting ? "Recording..." : "Record Transaction"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 9. CLOSE REGISTER SHIFT (Z-REPORT) MODAL                                  */}
      {/* ========================================================================= */}
      {showCloseShiftModal && activeSession && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5">
                <Banknote className="w-4 h-4 text-rose-600" />
                Close Register Shift & Generate Z-Report
              </h3>
              <button onClick={() => setShowCloseShiftModal(false)} className="text-[#71717A]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-[#F9FAFB] rounded-xl border border-[#EDEDED] space-y-1 text-xs">
              <div className="flex justify-between text-[#71717A]">
                <span>Opening Float:</span>
                <span className="font-mono">{formatCurrency(activeSession.openingFloat)}</span>
              </div>
              <div className="flex justify-between text-emerald-700 font-semibold">
                <span>Total Cash Sales:</span>
                <span className="font-mono">+{formatCurrency(activeSession.cashSalesAmount)}</span>
              </div>
              {activeSession.cashInTotal > 0 && (
                <div className="flex justify-between text-blue-700">
                  <span>Cash In Drops:</span>
                  <span className="font-mono">+{formatCurrency(activeSession.cashInTotal)}</span>
                </div>
              )}
              {activeSession.cashOutTotal > 0 && (
                <div className="flex justify-between text-rose-600">
                  <span>Cash Payouts:</span>
                  <span className="font-mono">-{formatCurrency(activeSession.cashOutTotal)}</span>
                </div>
              )}
              <div className="pt-1.5 border-t border-[#E4E4E7] flex justify-between font-bold text-sm text-[#18181B]">
                <span>Expected Drawer Cash:</span>
                <span className="font-mono font-black text-[#0D7A5F]">
                  {formatCurrency(activeSession.expectedCash ?? activeSession.openingFloat)}
                </span>
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="text-[#71717A] font-semibold block mb-1">
                  Actual Counted Cash in Drawer (PKR):
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  placeholder="Count the drawer, then type it here"
                  value={countedCashInput}
                  onChange={(e) => setCountedCashInput(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] focus:border-[#0D7A5F] rounded-xl p-3 font-mono font-bold text-lg outline-hidden"
                />
                <p className="text-[11px] text-[#71717A]">Blind count: enter what is physically in the drawer — expected cash is shown above only for the variance check after counting.</p>
              </div>

              {countedCashInput && (
                <div className="p-3 rounded-xl border flex items-center justify-between text-xs font-bold">
                  <span>Discrepancy (Over / Short):</span>
                  <span
                    className={cn(
                      "font-mono text-sm",
                      Number(countedCashInput) - (activeSession.expectedCash ?? 0) === 0
                        ? "text-emerald-700"
                        : Number(countedCashInput) - (activeSession.expectedCash ?? 0) > 0
                        ? "text-blue-700"
                        : "text-rose-600"
                    )}
                  >
                    {Number(countedCashInput) - (activeSession.expectedCash ?? 0) > 0 ? "+" : ""}
                    {formatCurrency(Number(countedCashInput) - (activeSession.expectedCash ?? 0))}
                  </span>
                </div>
              )}

              <div>
                <label className="text-[#71717A] font-semibold block mb-1">Shift Notes:</label>
                <input
                  type="text"
                  placeholder="e.g. Shift closed by Fatima with zero variance"
                  value={closeShiftNotes}
                  onChange={(e) => setCloseShiftNotes(e.target.value)}
                  className="w-full bg-[#F9FAFB] border border-[#D4D4D8] rounded-xl p-2.5 text-xs outline-hidden"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-2 border-t border-[#E4E4E7]">
              <button
                type="button"
                onClick={() => setShowCloseShiftModal(false)}
                className="px-3 py-2 rounded-xl border border-[#E4E4E7] text-xs font-semibold text-[#71717A]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCloseShift}
                disabled={shiftSubmitting || countedCashInput === ""}
                className="flex-1 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-bold text-xs shadow-xs"
              >
                {shiftSubmitting ? "Closing Shift..." : "Finalize & Close Shift (Z-Report)"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Z-REPORT RESULT MODAL (M12) */}
      {showZReportModal && zReportData && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E4E4E7] shadow-2xl max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-[#E4E4E7]">
              <h3 className="text-sm font-bold text-[#18181B] flex items-center gap-1.5">
                <Banknote className="w-4 h-4 text-[#0D7A5F]" />
                Z-Report — Shift Closed
              </h3>
              <button onClick={() => setShowZReportModal(false)} className="text-[#71717A]"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-1.5 text-xs">
              {[
                ["Session", zReportData.sessionNumber],
                ["Cashier", zReportData.cashierName],
                ["Opening float", formatCurrency(zReportData.openingFloat ?? 0)],
                ["Total sales", formatCurrency(zReportData.totalSalesAmount ?? 0)],
                ["Cash sales", formatCurrency(zReportData.cashSalesAmount ?? 0)],
                ["Expected drawer cash", formatCurrency(zReportData.expectedCash ?? 0)],
                ["Counted cash", formatCurrency(zReportData.closingCash ?? 0)],
              ].map(([k, v]: any) => (
                <div key={k} className="flex justify-between"><span className="text-[#71717A]">{k}:</span><span className="font-mono font-bold">{v ?? "—"}</span></div>
              ))}
              <div className="flex justify-between pt-1.5 border-t border-[#E4E4E7] text-sm">
                <span className="font-bold">Discrepancy (over / short):</span>
                <span className={cn("font-mono font-black", (zReportData.discrepancy ?? 0) === 0 ? "text-emerald-700" : (zReportData.discrepancy ?? 0) > 0 ? "text-blue-700" : "text-rose-600")}>
                  {(zReportData.discrepancy ?? 0) > 0 ? "+" : ""}{formatCurrency(zReportData.discrepancy ?? 0)}
                </span>
              </div>
              {zReportData.varianceStatus && <p className="text-[11px] text-[#71717A]">Variance status: <strong>{zReportData.varianceStatus}</strong>{zReportData.varianceStatus !== "none" && zReportData.varianceStatus !== "approved" ? " — Manager approval may be required in AC Hub Approvals." : ""}</p>}
            </div>
            <button type="button" onClick={() => setShowZReportModal(false)} className="w-full py-2.5 rounded-xl bg-[#0D7A5F] hover:bg-[#0A634D] text-white font-bold text-xs shadow-xs transition">Done</button>
          </div>
        </div>
      )}
    </div>
  );
}
