"use client";

/**
 * DateField — DD/MM/YYYY everywhere, regardless of browser locale.
 *
 * Drop-in replacement for native date input (whose rendering follows the
 * viewer's OS/browser locale and showed MM/DD/YYYY for the client).
 * Value in/out stays ISO "YYYY-MM-DD" so API/DB payloads are unchanged;
 * onChange receives an event-shaped object with target.value = ISO date,
 * so existing `(e) => setX(e.target.value)` handlers work untouched.
 * Typing is masked DD/MM/YYYY with validation; the calendar button opens
 * a month popover. "Today" is Pakistan time.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

export interface DateFieldInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    "type" | "value" | "defaultValue" | "onChange" | "lang"
  > {
  value?: string | null;
  onChange?: (e: { target: { value: string } }) => void;
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function isoParts(value?: string | null): { y: number; m: number; d: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
  if (!match) return null;
  return { y: Number(match[1]), m: Number(match[2]) - 1, d: Number(match[3]) };
}

function toIso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function toDisplay(value?: string | null): string {
  const p = isoParts(value);
  if (!p) return "";
  return `${String(p.d).padStart(2, "0")}/${String(p.m + 1).padStart(2, "0")}/${p.y}`;
}

function isRealDay(y: number, m: number, d: number): boolean {
  if (m < 0 || m > 11 || d < 1 || d > 31 || y < 1900 || y > 2100) return false;
  const date = new Date(Date.UTC(y, m, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m && date.getUTCDate() === d;
}

function pktTodayIso(): string {
  const shifted = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return toIso(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

function maskDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

export default function DateField({
  value,
  onChange,
  className,
  disabled,
  required,
  min,
  max,
  placeholder,
  ...rest
}: DateFieldInputProps) {
  const [text, setText] = useState(() => toDisplay(value));
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  // Calendar renders in a body portal with fixed positioning, clamped to the
  // viewport and flipped above the field when space below is short. An
  // absolutely-positioned popover inside a modal (overflow-y-auto) clipped
  // its right edge / Sunday column (live-verified 2026-12-15).
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const todayIso = pktTodayIso();
  const [view, setView] = useState(() => {
    const base = isoParts(value) || isoParts(todayIso)!;
    return { y: base.y, m: base.m };
  });

  useEffect(() => {
    if (!focused) {
      setText(toDisplay(value));
      setInvalid(false);
    }
  }, [value, focused]);

  useEffect(() => {
    if (!open) return;
    const base = isoParts(value) || isoParts(pktTodayIso())!;
    setView({ y: base.y, m: base.m });
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (
        wrapRef.current && !wrapRef.current.contains(t) &&
        !(popRef.current && popRef.current.contains(t))
      ) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const place = () => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const rect = wrap.getBoundingClientRect();
      const popW = Math.min(248, window.innerWidth - 16);
      const popH = popRef.current?.offsetHeight || 300;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - popW - 8));
      const below = rect.bottom + 4;
      const top =
        below + popH > window.innerHeight - 8 && rect.top - popH - 4 >= 8
          ? rect.top - popH - 4
          : Math.max(8, Math.min(below, window.innerHeight - popH - 8));
      setPos({ top, left });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, view]);

  const emit = (iso: string) => onChange?.({ target: { value: iso } });

  const commitText = (raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (digits.length === 0) {
      if (!required) {
        setInvalid(false);
        if (value) emit("");
      } else {
        setInvalid(true);
      }
      return;
    }
    if (digits.length !== 8) {
      setInvalid(true);
      return;
    }
    const d = Number(digits.slice(0, 2));
    const m = Number(digits.slice(2, 4)) - 1;
    const y = Number(digits.slice(4, 8));
    if (!isRealDay(y, m, d)) {
      setInvalid(true);
      return;
    }
    const iso = toIso(y, m, d);
    if ((min && iso < String(min)) || (max && iso > String(max))) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setText(toDisplay(iso));
    if (iso !== value) emit(iso);
  };

  const pick = (iso: string) => {
    setText(toDisplay(iso));
    setInvalid(false);
    setOpen(false);
    if (iso !== value) emit(iso);
  };

  const days = useMemo(() => {
    const first = new Date(Date.UTC(view.y, view.m, 1));
    const startOffset = (first.getUTCDay() + 6) % 7;
    const count = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
    const cells: Array<string | null> = [];
    for (let i = 0; i < startOffset; i++) cells.push(null);
    for (let d = 1; d <= count; d++) cells.push(toIso(view.y, view.m, d));
    return cells;
  }, [view]);

  const moveMonth = (delta: number) => {
    setView((v) => {
      const total = v.y * 12 + v.m + delta;
      return { y: Math.floor(total / 12), m: ((total % 12) + 12) % 12 };
    });
  };

  const fullWidth = /\bw-full\b/.test(className || "");

  return (
    <span ref={wrapRef} className={cn("relative", fullWidth ? "block w-full" : "inline-block")}>
      <input
        {...rest}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        disabled={disabled}
        required={required}
        placeholder={placeholder || "DD/MM/YYYY"}
        value={text}
        aria-invalid={invalid || undefined}
        title={invalid ? "Enter a valid date as DD/MM/YYYY" : rest.title}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commitText(text);
        }}
        onChange={(e) => {
          const masked = maskDisplay(e.target.value);
          setText(masked);
          setInvalid(false);
          if (masked.replace(/\D/g, "").length === 8) commitText(masked);
          else if (masked === "" && !required && value) emit("");
        }}
        className={cn(className, "pr-8", invalid && "border-red-400 ring-1 ring-red-300")}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Open calendar"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#71717A] hover:text-[#0D7A5F] disabled:opacity-40"
      >
        <CalendarDays className="h-4 w-4" />
      </button>
      {open && !disabled && typeof document !== "undefined" && createPortal(
        <span
          ref={popRef}
          style={{
            position: "fixed",
            top: pos?.top ?? -9999,
            left: pos?.left ?? -9999,
            width: "min(248px, calc(100vw - 16px))",
            visibility: pos ? "visible" : "hidden",
          }}
          className="z-[120] block rounded-xl border border-[#E4E4E7] bg-white p-3 shadow-xl"
        >
          <span className="mb-2 flex items-center justify-between">
            <button type="button" aria-label="Previous month" onClick={() => moveMonth(-1)} className="rounded p-1 hover:bg-[#F4F4F5]">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-xs font-bold text-[#18181B]">
              {MONTHS[view.m]} {view.y}
            </span>
            <button type="button" aria-label="Next month" onClick={() => moveMonth(1)} className="rounded p-1 hover:bg-[#F4F4F5]">
              <ChevronRight className="h-4 w-4" />
            </button>
          </span>
          <span className="grid grid-cols-7 gap-0.5 text-center text-[10px] font-semibold text-[#71717A]">
            {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map((d) => (
              <span key={d} className="py-0.5">{d}</span>
            ))}
          </span>
          <span className="grid grid-cols-7 gap-0.5">
            {days.map((iso, i) =>
              iso === null ? (
                <span key={`blank-${i}`} />
              ) : (
                <button
                  key={iso}
                  type="button"
                  disabled={Boolean((min && iso < String(min)) || (max && iso > String(max)))}
                  onClick={() => pick(iso)}
                  className={cn(
                    "rounded-lg py-1.5 text-xs font-medium text-[#18181B] hover:bg-[#E6F4F0] disabled:opacity-30",
                    iso === value && "bg-[#0D7A5F] font-bold text-white hover:bg-[#0D7A5F]",
                    iso === todayIso && iso !== value && "ring-1 ring-[#0D7A5F]"
                  )}
                >
                  {Number(iso.slice(8, 10))}
                </button>
              )
            )}
          </span>
          <span className="mt-2 flex items-center justify-between">
            <button type="button" onClick={() => pick(todayIso)} className="text-xs font-bold text-[#0D7A5F] hover:underline">
              Today
            </button>
            {!required && value ? (
              <button
                type="button"
                onClick={() => {
                  setText("");
                  setOpen(false);
                  emit("");
                }}
                className="text-xs font-semibold text-[#71717A] hover:underline"
              >
                Clear
              </button>
            ) : (
              <span className="text-[10px] text-[#A1A1AA]">DD/MM/YYYY</span>
            )}
          </span>
        </span>,
        document.body
      )}
    </span>
  );
}
