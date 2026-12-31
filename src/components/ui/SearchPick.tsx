"use client";

/**
 * A drop-down you can type in. Use it wherever someone picks a person, product, tool
 * or BOQ item. The list is drawn on top of the page, so a card, table or drawer with
 * hidden overflow never cuts it off.
 */
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "@/lib/utils";

export interface PickOption {
  value: string;
  label: string;
  /** Second line: designation, stock, code. Also searched. */
  hint?: string;
}

export default function SearchPick({ value, options, onChange, label, placeholder = "Choose", emptyLabel, disabled, className }: {
  value: string;
  options: PickOption[];
  onChange: (value: string) => void;
  /** Read by screen readers. */
  label: string;
  placeholder?: string;
  /** When set, the first row clears the choice and shows this text. */
  emptyLabel?: string;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [box, setBox] = useState<{ left: number; width: number; top?: number; bottom?: number; height: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const rows = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = options.filter((o) => {
      const text = `${o.label} ${o.hint || ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
    return emptyLabel && !words.length ? [{ value: "", label: emptyLabel }, ...found] : found;
  }, [options, query, emptyLabel]) as PickOption[];

  const current = options.find((o) => o.value === value);

  const place = () => {
    const r = button.current?.getBoundingClientRect();
    if (!r) return;
    const width = Math.min(Math.max(r.width, 260), window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    setBox(below >= 260 || below >= above
      ? { left, width, top: r.bottom + 4, height: Math.min(340, below) }
      : { left, width, bottom: window.innerHeight - r.top + 4, height: Math.min(340, above) });
  };
  useLayoutEffect(() => { if (open) place(); }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    const moved = (e: Event) => { if (!panel.current?.contains(e.target as Node)) place(); };
    document.addEventListener("mousedown", outside);
    window.addEventListener("scroll", moved, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("mousedown", outside);
      window.removeEventListener("scroll", moved, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const show = () => {
    setQuery("");
    setActive(Math.max(0, options.findIndex((o) => o.value === value) + (emptyLabel ? 1 : 0)));
    setOpen(true);
  };
  const choose = (row?: PickOption) => {
    if (!row) return;
    setOpen(false);
    button.current?.focus();
    if (row.value !== value) onChange(row.value);
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-haspopup="listbox"
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => { if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); show(); } }}
        className={cn(
          "h-10 w-full min-w-0 px-3 inline-flex items-center justify-between gap-2 text-left text-sm bg-white border border-[#D4D4D8] rounded-lg text-[#18181B] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] disabled:bg-[#F4F4F5] disabled:text-[#71717A] disabled:cursor-not-allowed",
          className
        )}
      >
        <span className={cn("truncate", !current && "text-[#71717A]")}>{current?.label || (value ? value : placeholder)}</span>
        <ChevronDown className="w-4 h-4 shrink-0 text-[#71717A]" aria-hidden />
      </button>
      {open && box && createPortal(
        <div
          ref={panel}
          style={{ position: "fixed", left: box.left, width: box.width, top: box.top, bottom: box.bottom, maxHeight: box.height }}
          className="z-[90] flex flex-col bg-white border border-[#E4E4E7] rounded-xl shadow-xl overflow-hidden"
        >
          <div className="relative border-b border-[#E4E4E7] shrink-0">
            <Search className="w-4 h-4 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2" aria-hidden />
            <input
              autoFocus
              value={query}
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              placeholder="Type to search"
              aria-label={`Search: ${label}`}
              aria-controls={`${id}-list`}
              aria-activedescendant={rows[active] ? `${id}-${active}` : undefined}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(rows.length - 1, i + 1)); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
                else if (e.key === "Enter") { e.preventDefault(); choose(rows[active]); }
                else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); button.current?.focus(); }
                else if (e.key === "Tab") setOpen(false);
              }}
              className="w-full h-11 pl-9 pr-3 text-sm bg-white text-[#18181B] placeholder:text-[#71717A] focus:outline-none"
            />
          </div>
          <ul ref={list} id={`${id}-list`} role="listbox" aria-label={label} className="overflow-y-auto p-1">
            {rows.map((row, i) => (
              <li
                key={row.value || "none"}
                id={`${id}-${i}`}
                role="option"
                aria-selected={row.value === value}
                onMouseMove={() => setActive(i)}
                onClick={() => choose(row)}
                className={cn("px-3 py-2 rounded-lg cursor-pointer flex items-center gap-2", i === active && "bg-[#F4F4F5]")}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-[#18181B] break-words">{row.label}</span>
                  {row.hint && <span className="block text-xs text-[#71717A] break-words">{row.hint}</span>}
                </span>
                {row.value === value && <Check className="w-4 h-4 shrink-0 text-[#0D7A5F]" aria-hidden />}
              </li>
            ))}
            {rows.length === 0 && <li className="px-3 py-6 text-center text-sm text-[#71717A]">Nothing matches &quot;{query}&quot;</li>}
          </ul>
        </div>,
        document.body
      )}
    </>
  );
}
