"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * Searchable account picker (type code or name to filter). Replaces the
 * native <select> with 70+ options in voucher forms, which also forced
 * its widest option's width and clipped the Debit/Credit fields.
 */
export type AccountOption = { value: string; label: string };

export default function AccountSelect({
  options,
  value,
  onChange,
  placeholder = "Select account…",
  className = "",
  required,
}: {
  options: AccountOption[];
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  required?: boolean;
}) {
  const selected = options.find((o) => o.value === value);
  const [text, setText] = useState(selected?.label || "");
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  // Dropdown renders in a body portal, fixed + viewport-clamped (flips above
  // when space below is short): absolute positioning inside overflow modals
  // clipped popovers (DateField Sunday column, live 2026-12-15).
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);

  useEffect(() => {
    setText(selected?.label || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (boxRef.current && !boxRef.current.contains(t) && !(popRef.current && popRef.current.contains(t))) {
        setOpen(false);
        setText(options.find((o) => o.value === value)?.label || "");
      }
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [options, value]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const box = boxRef.current;
      if (!box) return;
      const rect = box.getBoundingClientRect();
      const width = Math.min(Math.max(rect.width, 240), window.innerWidth - 16);
      const popH = popRef.current?.offsetHeight || 224;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const below = rect.bottom + 4;
      const top =
        below + popH > window.innerHeight - 8 && rect.top - popH - 4 >= 8
          ? rect.top - popH - 4
          : Math.max(8, Math.min(below, window.innerHeight - popH - 8));
      setPos({ top, left, width });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = text.trim().toLowerCase();
    const list =
      !q || (selected && q === selected.label.toLowerCase())
        ? options
        : options.filter((o) => o.label.toLowerCase().includes(q));
    return list.slice(0, 60);
  }, [options, text, selected]);

  return (
    <div ref={boxRef} className="relative flex-1 min-w-0">
      <input
        type="text"
        value={text}
        required={required && !value}
        placeholder={options.length ? `${placeholder} (type to search)` : "Loading accounts…"}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          if (value) onChange("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && open && filtered.length) {
            e.preventDefault();
            onChange(filtered[0].value);
            setText(filtered[0].label);
            setOpen(false);
          }
          if (e.key === "Escape") setOpen(false);
        }}
        className={`w-full min-w-0 ${className}`}
        autoComplete="off"
      />
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={popRef}
          style={{
            position: "fixed",
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            width: pos?.width ?? 240,
            visibility: pos ? "visible" : "hidden",
          }}
          className="z-[120] max-h-56 overflow-y-auto rounded-xl border border-[#E4E4E7] bg-white shadow-xl"
        >
          {filtered.length === 0 ? (
            <p className="p-2.5 text-xs text-[#71717A]">No account matches “{text}”.</p>
          ) : (
            filtered.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`block w-full px-2.5 py-2 text-left text-xs hover:bg-emerald-50 ${o.value === value ? "bg-emerald-50 font-bold" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onChange(o.value);
                  setText(o.label);
                  setOpen(false);
                }}
              >
                {o.label}
              </button>
            ))
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
