"use client";

/**
 * DateInput — drop-in replacement for the native date input.
 *
 * Why: the native control renders in the browser locale's order
 * (MM/DD/YYYY on en-US machines), while Pakistan uses DD/MM/YYYY. This
 * component ALWAYS displays and accepts DD/MM/YYYY, with a calendar
 * popover plus typed entry. The value handed to onChange is the exact
 * same ISO `YYYY-MM-DD` string the native input produced
 * (e.target.value), so no API/schema/timezone behaviour changes.
 *
 * Invalid typed dates (e.g. 31/02/2026) show an error state and are
 * never emitted or silently reinterpreted as MM/DD.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  daysInMonth,
  isoInRange,
  isoToDisplay,
  maskDateDigits,
  parseDisplayToIso,
  parseIso,
  toIso,
} from "@/lib/dateInput";

export interface DateInputProps {
  /** ISO YYYY-MM-DD value (same as native date input). */
  value?: string | null;
  /** Receives a change event whose target.value is ISO YYYY-MM-DD (or ""). */
  onChange?: (e: React.ChangeEvent<HTMLInputElement>) => void;
  className?: string;
  disabled?: boolean;
  required?: boolean;
  /** ISO YYYY-MM-DD bounds, as on the native input. */
  min?: string;
  max?: string;
  name?: string;
  id?: string;
  title?: string;
  placeholder?: string;
  "aria-label"?: string;
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

function todayIso(): string {
  // Pakistan calendar day (fixed UTC+05:00, no DST) — matches pktTime rules.
  const pkt = new Date(Date.now() + 5 * 60 * 60 * 1000);
  return toIso(pkt.getUTCFullYear(), pkt.getUTCMonth() + 1, pkt.getUTCDate());
}

export default function DateInput({
  value,
  onChange,
  className,
  disabled,
  required,
  min,
  max,
  name,
  id,
  title,
  placeholder = "DD/MM/YYYY",
  "aria-label": ariaLabel,
}: DateInputProps) {
  const iso = value ?? "";
  const [text, setText] = useState(() => isoToDisplay(iso));
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Calendar view month + keyboard-focused day (ISO).
  const initial = parseIso(iso) ?? parseIso(todayIso())!;
  const [viewYear, setViewYear] = useState(initial.year);
  const [viewMonth, setViewMonth] = useState(initial.month);
  const [focusIso, setFocusIso] = useState<string>(iso || todayIso());

  // Keep the text in sync with external value changes while not editing.
  useEffect(() => {
    if (!focused) {
      setText(isoToDisplay(iso));
      setError(null);
    }
  }, [iso, focused]);

  useEffect(() => {
    if (!open) return;
    const p = parseIso(iso) ?? parseIso(todayIso())!;
    setViewYear(p.year);
    setViewMonth(p.month);
    setFocusIso(iso || todayIso());
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open, iso]);

  const emit = (nextIso: string) => {
    onChange?.({ target: { value: nextIso, name } } as React.ChangeEvent<HTMLInputElement>);
  };

  const commitText = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setError(required ? "Date is required (DD/MM/YYYY)" : null);
      if (iso) emit("");
      return !required;
    }
    const parsed = parseDisplayToIso(trimmed);
    if (!parsed) {
      setError("Enter a real date as DD/MM/YYYY");
      return false;
    }
    if (!isoInRange(parsed, min, max)) {
      setError(
        min && parsed < min
          ? `Date must be on or after ${isoToDisplay(min)}`
          : `Date must be on or before ${isoToDisplay(max)}`
      );
      return false;
    }
    setError(null);
    setText(isoToDisplay(parsed));
    if (parsed !== iso) emit(parsed);
    return true;
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const masked = maskDateDigits(e.target.value);
    setText(masked);
    if (masked.length === 10) commitText(masked);
    else if (error) setError(null);
  };

  const pick = (pickedIso: string) => {
    if (!isoInRange(pickedIso, min, max)) return;
    setError(null);
    setText(isoToDisplay(pickedIso));
    setOpen(false);
    if (pickedIso !== iso) emit(pickedIso);
    inputRef.current?.focus();
  };

  const shiftMonth = (delta: number) => {
    const d = new Date(Date.UTC(viewYear, viewMonth - 1 + delta, 1));
    setViewYear(d.getUTCFullYear());
    setViewMonth(d.getUTCMonth() + 1);
  };

  const moveFocus = (days: number) => {
    const p = parseIso(focusIso) ?? parseIso(todayIso())!;
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
    const next = toIso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    setFocusIso(next);
    setViewYear(d.getUTCFullYear());
    setViewMonth(d.getUTCMonth() + 1);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (open) {
      if (e.key === "Escape") { e.preventDefault(); setOpen(false); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); moveFocus(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); moveFocus(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(-7); }
      else if (e.key === "ArrowDown") { e.preventDefault(); moveFocus(7); }
      else if (e.key === "PageUp") { e.preventDefault(); shiftMonth(-1); }
      else if (e.key === "PageDown") { e.preventDefault(); shiftMonth(1); }
      else if (e.key === "Enter") { e.preventDefault(); pick(focusIso); }
    } else if (e.key === "Enter") {
      // Commit typed entry without submitting the surrounding form.
      if (text.trim() && text !== isoToDisplay(iso)) { e.preventDefault(); commitText(text); }
    } else if (e.key === "ArrowDown" && e.altKey) {
      e.preventDefault();
      if (!disabled) setOpen(true);
    }
  };

  const cells = useMemo(() => {
    const firstWeekday = (new Date(Date.UTC(viewYear, viewMonth - 1, 1)).getUTCDay() + 6) % 7; // Mon=0
    const count = daysInMonth(viewYear, viewMonth);
    const out: (string | null)[] = Array(firstWeekday).fill(null);
    for (let d = 1; d <= count; d++) out.push(toIso(viewYear, viewMonth, d));
    return out;
  }, [viewYear, viewMonth]);

  const today = todayIso();
  const years = useMemo(() => {
    const base = parseIso(today)?.year ?? viewYear;
    const list: number[] = [];
    for (let y = base - 80; y <= base + 20; y++) list.push(y);
    if (!list.includes(viewYear)) list.push(viewYear);
    return list.sort((a, b) => a - b);
  }, [today, viewYear]);

  return (
    <span ref={rootRef} className="relative inline-flex w-full max-w-full align-middle">
      <input
        ref={inputRef}
        id={id}
        name={name}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder={placeholder}
        title={error ?? title}
        aria-label={ariaLabel}
        aria-invalid={error ? true : undefined}
        disabled={disabled}
        required={required}
        value={text}
        onChange={handleChange}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          if (text !== isoToDisplay(iso)) commitText(text);
        }}
        onKeyDown={onKeyDown}
        className={cn(className, "min-w-0 flex-1 pr-8", error && "border-red-500 ring-1 ring-red-400")}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Open calendar"
        title="Open calendar"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => !disabled && setOpen((o) => !o)}
        className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-zinc-500 hover:text-zinc-800 disabled:opacity-40"
      >
        <Calendar className="h-3.5 w-3.5" />
      </button>
      {error && (
        <span className="absolute left-0 top-full z-50 mt-1 whitespace-nowrap rounded-md bg-red-600 px-2 py-1 text-[11px] font-medium text-white shadow-lg">
          {error}
        </span>
      )}
      {open && !disabled && (
        <span className="absolute left-0 top-full z-50 mt-1 block w-[280px] max-w-[calc(100vw-2rem)] rounded-xl border border-zinc-200 bg-white p-3 shadow-xl">
          <span className="mb-2 flex items-center justify-between gap-1">
            <button type="button" aria-label="Previous month" onMouseDown={(e) => e.preventDefault()} onClick={() => shiftMonth(-1)} className="rounded p-1 text-zinc-600 hover:bg-zinc-100">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="flex items-center gap-1 text-xs font-semibold text-zinc-800">
              <select
                aria-label="Month"
                value={viewMonth}
                onChange={(e) => setViewMonth(Number(e.target.value))}
                className="rounded border border-zinc-200 bg-white px-1 py-0.5 text-xs"
              >
                {MONTHS.map((m, i) => (
                  <option key={m} value={i + 1}>{m}</option>
                ))}
              </select>
              <select
                aria-label="Year"
                value={viewYear}
                onChange={(e) => setViewYear(Number(e.target.value))}
                className="rounded border border-zinc-200 bg-white px-1 py-0.5 text-xs"
              >
                {years.map((y) => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </span>
            <button type="button" aria-label="Next month" onMouseDown={(e) => e.preventDefault()} onClick={() => shiftMonth(1)} className="rounded p-1 text-zinc-600 hover:bg-zinc-100">
              <ChevronRight className="h-4 w-4" />
            </button>
          </span>
          <span className="grid grid-cols-7 gap-0.5 text-center">
            {WEEKDAYS.map((d) => (
              <span key={d} className="py-1 text-[10px] font-semibold uppercase text-zinc-400">{d}</span>
            ))}
            {cells.map((cellIso, i) =>
              cellIso === null ? (
                <span key={`x-${i}`} />
              ) : (
                <button
                  key={cellIso}
                  type="button"
                  disabled={!isoInRange(cellIso, min, max)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(cellIso)}
                  onMouseEnter={() => setFocusIso(cellIso)}
                  className={cn(
                    "rounded-md py-1.5 text-xs text-zinc-800 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-30",
                    cellIso === today && "font-bold text-emerald-700 ring-1 ring-emerald-300",
                    cellIso === focusIso && "bg-zinc-100",
                    cellIso === iso && "bg-emerald-600 font-semibold text-white hover:bg-emerald-600"
                  )}
                >
                  {Number(cellIso.slice(8, 10))}
                </button>
              )
            )}
          </span>
          <span className="mt-2 flex items-center justify-between border-t border-zinc-100 pt-2">
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(today)} className="text-xs font-semibold text-emerald-700 hover:underline">
              Today
            </button>
            {!required && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setText(""); setError(null); setOpen(false); if (iso) emit(""); }}
                className="text-xs font-medium text-zinc-500 hover:underline"
              >
                Clear
              </button>
            )}
          </span>
        </span>
      )}
    </span>
  );
}
