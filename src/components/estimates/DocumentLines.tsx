"use client";

/**
 * Items of an estimate, BOQ, quotation or direct invoice. The columns follow
 * the client's own sheets: a BOQ shows material and labour, a quotation shows
 * model and TR, an estimate shows quantity and rate. Everything else about a
 * line sits behind its "more" arrow.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, GripVertical, Plus, Trash2 } from "lucide-react";
import { cn, formatCurrency } from "@/lib/utils";
import toastNotify from "@/lib/toast";

export interface DraftItem {
  description: string;
  unit: string;
  qty: string;
  rate: string;
  productId: string;
  section: string;
  itemNo: string;
  materialRate: string;
  labourRate: string;
  model: string;
  capacity: string;
  taxPercent: string;
  lineNotes: string;
}

export const blankItem = (): DraftItem => ({
  description: "", unit: "unit", qty: "1", rate: "", productId: "",
  section: "", itemNo: "", materialRate: "", labourRate: "",
  model: "", capacity: "", taxPercent: "", lineNotes: "",
});

const num = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const lineRate = (i: DraftItem) => num(i.rate) || num(i.materialRate) + num(i.labourRate);
export const lineTotal = (i: DraftItem) => num(i.qty) * lineRate(i);

/** Has the user put anything in this row yet? */
export const lineHasContent = (i: DraftItem) =>
  Boolean(i.description.trim() || i.productId || i.rate || i.materialRate || i.labourRate || i.model.trim() || i.itemNo.trim());

type Product = Record<string, any>;
type LineKind = "ESTIMATE" | "BOQ" | "QUOTATION" | "INVOICE";

const FIELD =
  "w-full h-10 px-2 rounded-lg border border-[#E4E4E7] bg-white text-sm text-[#18181B] placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20";
const NUM_FIELD = cn(FIELD, "text-right tabular-nums");
const CAPTION = "text-xs font-medium text-[#71717A]";

export default function DocumentLines({
  kind,
  items,
  setItems,
  products,
  showSplit,
  showModel,
  canAddProduct,
  onProductAdded,
}: {
  kind: LineKind;
  items: DraftItem[];
  setItems: React.Dispatch<React.SetStateAction<DraftItem[]>>;
  products: Product[];
  showSplit: boolean;
  showModel: boolean;
  canAddProduct: boolean;
  onProductAdded: (product: Product) => void;
}) {
  const [openLine, setOpenLine] = useState<number | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragArmed, setDragArmed] = useState<number | null>(null);
  const [adding, setAdding] = useState<{ index: number; name: string } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusLine = useRef<number | null>(null);

  const isBoq = kind === "BOQ";
  const split = isBoq && showSplit;
  const model = kind === "QUOTATION" && showModel;

  const columns = [
    "4rem", // item no
    "minmax(0,1fr)",
    ...(model ? ["9rem", "4.5rem"] : []),
    "4.5rem", // unit
    "4.5rem", // qty
    ...(split ? ["5.5rem", "5.5rem"] : []),
    "6rem", // rate
    "6.5rem", // total
    "4rem", // actions
  ].join(" ");
  const rowGrid = "grid grid-cols-2 gap-2 xl:[grid-template-columns:var(--line-cols)] xl:gap-2 xl:items-start";
  const gridVar = { "--line-cols": columns } as React.CSSProperties;

  useEffect(() => {
    if (focusLine.current === null) return;
    rootRef.current?.querySelector<HTMLElement>(`[data-line-name="${focusLine.current}"]`)?.focus();
    focusLine.current = null;
  }, [items.length]);

  const patch = (idx: number, change: Partial<DraftItem>) =>
    setItems((prev) => prev.map((p, i) => (i === idx ? { ...p, ...change } : p)));

  /** Material and labour fill the rate until someone types a different rate. */
  const patchSplit = (idx: number, change: Partial<Pick<DraftItem, "materialRate" | "labourRate">>) =>
    setItems((prev) =>
      prev.map((p, i) => {
        if (i !== idx) return p;
        const next = { ...p, ...change };
        if (!p.rate || num(p.rate) === num(p.materialRate) + num(p.labourRate))
          next.rate = String(num(next.materialRate) + num(next.labourRate) || "");
        return next;
      })
    );

  const addLine = (section?: string) => {
    focusLine.current = items.length;
    setItems((prev) => [...prev, { ...blankItem(), section: section ?? prev[prev.length - 1]?.section ?? "" }]);
  };

  const addSection = () => {
    const used = new Set(items.map((i) => i.section));
    let n = 1;
    while (used.has(`Section ${n}`)) n += 1;
    // An untouched first row becomes the section instead of staying above it.
    if (items.length === 1 && !lineHasContent(items[0])) return patch(0, { section: `Section ${n}` });
    addLine(`Section ${n}`);
  };

  /** Rename the heading for every line of its run; blank joins the run above. */
  const renameSection = (from: number, value: string) =>
    setItems((prev) => {
      const old = prev[from].section;
      const next = value.trim() || (from > 0 ? prev[from - 1].section : "");
      let end = from;
      while (end < prev.length && prev[end].section === old) end += 1;
      return prev.map((p, i) => (i >= from && i < end ? { ...p, section: next } : p));
    });

  const move = (from: number, to: number) => {
    setItems((prev) => {
      if (to < 0 || to >= prev.length || from === to) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      // A line dropped into another section belongs to that section.
      next.splice(to, 0, { ...moved, section: prev[to].section });
      return next;
    });
    setOpenLine(null);
  };

  const pickProduct = (idx: number, product: Product) => {
    const price = num(product.unitPrice) > 0 ? String(product.unitPrice) : "";
    setItems((prev) =>
      prev.map((p, i) => {
        if (i !== idx) return p;
        const noSplitYet = !p.materialRate && !p.labourRate;
        return {
          ...p,
          productId: product.id,
          description: String(product.name || p.description),
          unit: String(product.unit || p.unit),
          rate: price || p.rate,
          materialRate: split && noSplitYet ? price : p.materialRate,
        };
      })
    );
  };

  return (
    <div ref={rootRef} style={gridVar}>
      <div className={cn(rowGrid, "hidden xl:grid pb-2")} aria-hidden="true">
        <span className={CAPTION}>Item no.</span>
        <span className={CAPTION}>{isBoq ? "Description" : "Item"}</span>
        {model && <><span className={CAPTION}>Model</span><span className={CAPTION}>TR</span></>}
        <span className={CAPTION}>Unit</span>
        <span className={cn(CAPTION, "text-right")}>Qty</span>
        {split && <><span className={cn(CAPTION, "text-right")}>Material</span><span className={cn(CAPTION, "text-right")}>Labour</span></>}
        <span className={cn(CAPTION, "text-right")}>{kind === "QUOTATION" ? "Unit price" : "Rate"}</span>
        <span className={cn(CAPTION, "text-right")}>Total (PKR)</span>
        <span />
      </div>

      <div className="space-y-2">
        {items.map((item, idx) => {
          const product = item.productId ? products.find((x) => x.id === item.productId) : null;
          const stock = num(product?.stockQuantity);
          const headed = item.section !== (items[idx - 1]?.section ?? "");
          const open = openLine === idx;
          return (
            <React.Fragment key={idx}>
              {headed && (
                <SectionHeading key={`${idx}-${item.section}`} value={item.section} onCommit={(v) => renameSection(idx, v)} />
              )}
              <div
                className={cn("rounded-xl border border-[#E4E4E7] p-3 xl:rounded-none xl:border-0 xl:p-0", dragFrom === idx && "opacity-50")}
                draggable={dragArmed === idx}
                onDragStart={() => setDragFrom(idx)}
                onDragEnd={() => { setDragFrom(null); setDragArmed(null); }}
                onDragOver={(e) => { if (dragFrom !== null) e.preventDefault(); }}
                onDrop={(e) => {
                  if (dragFrom === null) return;
                  e.preventDefault();
                  move(dragFrom, idx);
                  setDragFrom(null);
                }}
              >
                <div className={rowGrid}>
                  <Cell caption="Item no.">
                    <span className="flex items-center gap-1">
                      <span
                        title="Drag to move this line"
                        className="hidden xl:inline cursor-grab text-[#A1A1AA] -ml-1"
                        onMouseDown={() => setDragArmed(idx)}
                        onMouseUp={() => setDragArmed(null)}
                      >
                        <GripVertical className="w-3.5 h-3.5" />
                      </span>
                      <input value={item.itemNo} placeholder={String(idx + 1)} aria-label={`Item number, line ${idx + 1}`} onChange={(e) => patch(idx, { itemNo: e.target.value })} className={cn(FIELD, "px-1.5")} />
                    </span>
                  </Cell>
                  <div className="col-span-2 order-first xl:order-none xl:col-span-1 min-w-0">
                    <ItemPicker
                      index={idx}
                      value={item.description}
                      products={products}
                      canAddProduct={canAddProduct}
                      onType={(v) => patch(idx, { description: v })}
                      onPick={(p, viaCode) => {
                        pickProduct(idx, p);
                        // A barcode scanner ends with Enter: be ready for the next scan.
                        if (viaCode && idx === items.length - 1) addLine();
                      }}
                      onAddNew={(name) => setAdding({ index: idx, name })}
                    />
                    {product && (
                      <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
                        <span className={num(item.qty) > stock ? "text-amber-700 font-medium" : "text-[#71717A]"}>
                          {product.sku ? `${product.sku} · ` : ""}
                          {num(item.qty) > stock ? `only ${stock} in stock, so it cannot be invoiced yet` : `${stock} in stock`}
                        </span>
                        <button type="button" onClick={() => patch(idx, { productId: "" })} className="text-[#71717A] underline hover:text-[#18181B]">Unlink from stock</button>
                      </p>
                    )}
                  </div>
                  {model && (
                    <>
                      <Cell caption="Model"><input value={item.model} aria-label={`Model, line ${idx + 1}`} onChange={(e) => patch(idx, { model: e.target.value })} className={FIELD} /></Cell>
                      <Cell caption="TR"><input value={item.capacity} aria-label={`TR or capacity, line ${idx + 1}`} onChange={(e) => patch(idx, { capacity: e.target.value })} className={FIELD} /></Cell>
                    </>
                  )}
                  <Cell caption="Unit"><input value={item.unit} list="estimate-units" aria-label={`Unit, line ${idx + 1}`} onChange={(e) => patch(idx, { unit: e.target.value })} className={FIELD} /></Cell>
                  <Cell caption="Qty"><input value={item.qty} inputMode="decimal" aria-label={`Quantity, line ${idx + 1}`} onChange={(e) => patch(idx, { qty: e.target.value })} className={NUM_FIELD} /></Cell>
                  {split && (
                    <>
                      <Cell caption="Material"><input value={item.materialRate} inputMode="decimal" placeholder="0" aria-label={`Material rate, line ${idx + 1}`} onChange={(e) => patchSplit(idx, { materialRate: e.target.value })} className={NUM_FIELD} /></Cell>
                      <Cell caption="Labour"><input value={item.labourRate} inputMode="decimal" placeholder="0" aria-label={`Labour rate, line ${idx + 1}`} onChange={(e) => patchSplit(idx, { labourRate: e.target.value })} className={NUM_FIELD} /></Cell>
                    </>
                  )}
                  <Cell caption={kind === "QUOTATION" ? "Unit price" : "Rate"}><input value={item.rate} inputMode="decimal" placeholder="0" aria-label={`Rate, line ${idx + 1}`} onChange={(e) => patch(idx, { rate: e.target.value })} className={NUM_FIELD} /></Cell>
                  <Cell caption="Total">
                    <span className="h-10 flex items-center xl:justify-end text-sm font-semibold tabular-nums text-[#18181B]">{lineTotal(item).toLocaleString("en-PK", { maximumFractionDigits: 2 })}</span>
                  </Cell>
                  <span className="flex items-center justify-end h-10 self-end xl:self-auto">
                    <button type="button" aria-label={`More about line ${idx + 1}`} aria-expanded={open} title="More" onClick={() => setOpenLine(open ? null : idx)} className="h-9 w-8 inline-flex items-center justify-center rounded-lg text-[#71717A] hover:bg-[#F4F4F5]">
                      <ChevronDown className={cn("w-4 h-4 transition", open && "rotate-180")} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove line ${idx + 1}`}
                      title="Remove"
                      onClick={() => {
                        setOpenLine(null);
                        setItems((prev) => (prev.length === 1 ? [blankItem()] : prev.filter((_, i) => i !== idx)));
                      }}
                      className="h-9 w-8 inline-flex items-center justify-center rounded-lg text-[#71717A] hover:text-rose-600 hover:bg-rose-50"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </span>
                </div>

                {open && (
                  <div className="mt-2 rounded-lg bg-[#FAFAFA] border border-[#E4E4E7] p-3 grid grid-cols-2 md:grid-cols-4 gap-3 items-end">
                    <label className="col-span-2"><span className={CAPTION}>Note for this line</span><input value={item.lineNotes} onChange={(e) => patch(idx, { lineNotes: e.target.value })} className={cn(FIELD, "mt-1")} /></label>
                    {!model && (
                      <>
                        <label><span className={CAPTION}>Model</span><input value={item.model} onChange={(e) => patch(idx, { model: e.target.value })} className={cn(FIELD, "mt-1")} /></label>
                        <label><span className={CAPTION}>TR / size</span><input value={item.capacity} onChange={(e) => patch(idx, { capacity: e.target.value })} className={cn(FIELD, "mt-1")} /></label>
                      </>
                    )}
                    {!split && kind !== "INVOICE" && (
                      <>
                        <label><span className={CAPTION}>Material rate</span><input value={item.materialRate} inputMode="decimal" onChange={(e) => patchSplit(idx, { materialRate: e.target.value })} className={cn(NUM_FIELD, "mt-1")} /></label>
                        <label><span className={CAPTION}>Labour rate</span><input value={item.labourRate} inputMode="decimal" onChange={(e) => patchSplit(idx, { labourRate: e.target.value })} className={cn(NUM_FIELD, "mt-1")} /></label>
                      </>
                    )}
                    {kind !== "INVOICE" && (
                      <label><span className={CAPTION}>Tax % shown on this line</span><input value={item.taxPercent} inputMode="decimal" onChange={(e) => patch(idx, { taxPercent: e.target.value })} className={cn(NUM_FIELD, "mt-1")} /></label>
                    )}
                    <span className="flex gap-3 h-10 items-center text-sm font-medium text-[#0D7A5F]">
                      <button type="button" disabled={idx === 0} onClick={() => move(idx, idx - 1)} className="hover:underline disabled:text-[#A1A1AA] disabled:no-underline">Move up</button>
                      <button type="button" disabled={idx === items.length - 1} onClick={() => move(idx, idx + 1)} className="hover:underline disabled:text-[#A1A1AA] disabled:no-underline">Move down</button>
                    </span>
                  </div>
                )}
              </div>
            </React.Fragment>
          );
        })}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={() => addLine()} className="h-10 px-4 rounded-lg border border-[#D4D4D8] bg-white hover:bg-[#F4F4F5] text-sm font-semibold text-[#18181B] inline-flex items-center gap-1.5">
          <Plus className="w-4 h-4" /> Add item
        </button>
        {isBoq && (
          <button type="button" onClick={addSection} className="h-10 px-4 rounded-lg text-sm font-semibold text-[#52525B] hover:bg-[#F4F4F5]">Add section</button>
        )}
      </div>

      <datalist id="estimate-units">
        {["unit", "pcs", "nos", "set", "job", "sq ft", "rft", "kg", "litre", "day", "hour"].map((u) => <option key={u} value={u} />)}
      </datalist>

      {adding && (
        <NewProductDialog
          name={adding.name}
          onClose={() => setAdding(null)}
          onAdded={(product) => {
            onProductAdded(product);
            pickProduct(adding.index, product);
            setAdding(null);
          }}
        />
      )}
    </div>
  );
}

function Cell({ caption, children }: { caption: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <span className={cn(CAPTION, "xl:hidden block mb-1")}>{caption}</span>
      {children}
    </div>
  );
}

function SectionHeading({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [text, setText] = useState(value);
  return (
    <input
      value={text}
      aria-label="Section heading"
      placeholder="Section heading"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => { if (text !== value) onCommit(text); }}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
      className="w-full h-10 px-2.5 mt-2 rounded-lg bg-[#F4F4F5] border border-transparent text-sm font-bold text-[#18181B] focus:outline-none focus:bg-white focus:border-[#0D7A5F] focus:ring-2 focus:ring-[#0D7A5F]/20"
    />
  );
}

/** Type to search stock; pick a product, add a missing one, or keep the words as typed. */
function ItemPicker({
  index, value, products, canAddProduct, onType, onPick, onAddNew,
}: {
  index: number;
  value: string;
  products: Product[];
  canAddProduct: boolean;
  onType: (v: string) => void;
  onPick: (product: Product, viaCode: boolean) => void;
  onAddNew: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listId = `line-products-${index}`;
  const q = value.trim().toLowerCase();

  const matches = useMemo(() => {
    if (!open) return [];
    const words = q.split(/\s+/).filter(Boolean);
    return products
      .filter((p) => {
        const hay = `${p.sku || ""} ${p.name || ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .slice(0, 8);
  }, [open, q, products]);

  const showAdd = canAddProduct && q.length > 1 && !products.some((p) => String(p.name || "").trim().toLowerCase() === q);
  const optionCount = matches.length + (showAdd ? 1 : 0);

  const choose = (i: number) => {
    setOpen(false);
    setActive(-1);
    if (i < matches.length) onPick(matches[i], false);
    else onAddNew(value.trim());
  };

  return (
    <div className="relative">
      <textarea
        rows={1}
        data-line-name={index}
        value={value}
        role="combobox"
        aria-expanded={open && optionCount > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
        aria-label={`Item, line ${index + 1}`}
        placeholder="Search stock or type the work"
        onChange={(e) => { onType(e.target.value); setOpen(true); setActive(-1); }}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            if (!open || optionCount === 0) return;
            e.preventDefault();
            const step = e.key === "ArrowDown" ? 1 : -1;
            setActive((a) => (a + step + optionCount) % optionCount);
          } else if (e.key === "Enter" && !e.shiftKey) {
            const byCode = q && products.find((p) => String(p.sku || "").trim().toLowerCase() === q);
            if (open && active >= 0) { e.preventDefault(); choose(active); }
            else if (byCode) { e.preventDefault(); setOpen(false); onPick(byCode, true); }
            else { e.preventDefault(); setOpen(false); }
          } else if (e.key === "Escape" && open) {
            e.stopPropagation();
            setOpen(false);
          }
        }}
        className={cn(FIELD, "h-auto min-h-10 py-2.5 leading-5 resize-y [field-sizing:content]")}
      />
      {open && optionCount > 0 && (
        <ul id={listId} role="listbox" className="absolute left-0 top-full mt-1 z-30 w-full min-w-[18rem] max-h-80 overflow-y-auto rounded-xl border border-[#E4E4E7] bg-white py-1 shadow-lg">
          {matches.map((p, i) => (
            <li
              key={p.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={active === i}
              onMouseDown={(e) => { e.preventDefault(); choose(i); }}
              className={cn("px-3 py-2 cursor-pointer hover:bg-[#F4F4F5]", active === i && "bg-[#F4F4F5]")}
            >
              <span className="block text-sm text-[#18181B]">{p.name}</span>
              <span className="block text-xs text-[#71717A]">
                {p.sku ? `${p.sku} · ` : ""}{num(p.stockQuantity)} {p.unit || ""} in stock{num(p.unitPrice) > 0 ? ` · ${formatCurrency(num(p.unitPrice))}` : ""}
              </span>
            </li>
          ))}
          {showAdd && (
            <li
              id={`${listId}-${matches.length}`}
              role="option"
              aria-selected={active === matches.length}
              onMouseDown={(e) => { e.preventDefault(); choose(matches.length); }}
              className={cn("px-3 py-2.5 cursor-pointer text-sm font-semibold text-[#0D7A5F] hover:bg-[#F4F4F5]", matches.length > 0 && "border-t border-[#E4E4E7]", active === matches.length && "bg-[#F4F4F5]")}
            >
              Add “{value.trim().slice(0, 60)}” as a new product
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

function NewProductDialog({ name, onClose, onAdded }: { name: string; onClose: () => void; onAdded: (product: Product) => void }) {
  const [form, setForm] = useState({ name, sku: `ITM-${Date.now().toString(36).toUpperCase()}`, unit: "pcs", unitPrice: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "create_product", name: form.name.trim(), sku: form.sku.trim(), unit: form.unit.trim() || "pcs", unitPrice: Number(form.unitPrice) || 0 }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || "The product was not added.");
      toastNotify.success(`${data.name} added to products`);
      onAdded({ stockQuantity: 0, ...data });
    } catch (err: any) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Add a product" onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}>
      <form onSubmit={save} className="w-full max-w-md rounded-2xl bg-white p-6 space-y-4 shadow-xl">
        <div>
          <h2 className="text-base font-bold text-[#18181B]">Add a product</h2>
          <p className="text-sm text-[#71717A] mt-1">It starts with no stock. The store adds stock when it arrives.</p>
        </div>
        <label className="block"><span className={CAPTION}>Name</span><input required autoFocus value={form.name} onChange={set("name")} className={cn(FIELD, "mt-1")} /></label>
        <div className="grid grid-cols-3 gap-3">
          <label><span className={CAPTION}>Code</span><input required value={form.sku} onChange={set("sku")} className={cn(FIELD, "mt-1")} /></label>
          <label><span className={CAPTION}>Unit</span><input value={form.unit} list="estimate-units" onChange={set("unit")} className={cn(FIELD, "mt-1")} /></label>
          <label><span className={CAPTION}>Sale price</span><input type="number" min="0" step="any" value={form.unitPrice} onChange={set("unitPrice")} className={cn(NUM_FIELD, "mt-1")} /></label>
        </div>
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 px-4 rounded-lg text-sm font-medium text-[#52525B] hover:bg-[#F4F4F5]">Cancel</button>
          <button type="submit" disabled={busy} className="h-10 px-4 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold disabled:opacity-50">{busy ? "Adding…" : "Add product"}</button>
        </div>
      </form>
    </div>
  );
}
