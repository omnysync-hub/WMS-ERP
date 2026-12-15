"use client";

/**
 * MonthField — "December 2026" everywhere, regardless of browser locale.
 * Drop-in replacement for native month input; value in/out stays
 * "YYYY-MM", onChange receives { target: { value } } like DateField.
 * Typed entry is MM/YYYY (month name also accepted); popover is a
 * month/year grid. "This month" is Pakistan time.
 */
import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  MONTH_NAMES,
  maskMonthDigits,
  monthToDisplay,
  monthToEditText,
  parseMonthText,
  pktCurrentMonth,
} from "@/lib/monthTimeInput";
import { popoverClassName, popoverStyle, useFieldPopover } from "./useFieldPopover";

export interface MonthFieldInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    "type" | "value" | "defaultValue" | "onChange" | "lang"
  > {
  value?: string | null;
  onChange?: (e: { target: { value: string } }) => void;
}

export default function MonthField({
  value,
  onChange,
  className,
  disabled,
  required,
  min,
  max,
  placeholder,
  ...rest
}: MonthFieldInputProps) {
  const [text, setText] = useState(() => monthToDisplay(value));
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [viewYear, setViewYear] = useState(() =>
    Number(String(value || pktCurrentMonth()).slice(0, 4))
  );
  const { wrapRef, popRef, pos } = useFieldPopover(open, setOpen, 248);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!focused) {
      setText(monthToDisplay(value));
      setInvalid(false);
    }
  }, [value, focused]);

  useEffect(() => {
    if (open) setViewYear(Number(String(value || pktCurrentMonth()).slice(0, 4)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const emit = (v: string) => onChange?.({ target: { value: v } });
  const inRange = (v: string) =>
    !(min && v < String(min).slice(0, 7)) && !(max && v > String(max).slice(0, 7));

  const commitText = (raw: string) => {
    if (raw.trim() === "") {
      if (!required) {
        setInvalid(false);
        if (value) emit("");
      } else setInvalid(true);
      return;
    }
    const parsed = parseMonthText(raw);
    if (!parsed || !inRange(parsed)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) emit(parsed);
  };

  const pick = (v: string) => {
    setInvalid(false);
    setOpen(false);
    if (v !== value) emit(v);
  };

  const fullWidth = /\bw-full\b/.test(className || "");

  return (
    <span ref={wrapRef} className={cn("relative", fullWidth ? "block w-full" : "inline-block")}>
      <input
        {...rest}
        ref={inputRef}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        disabled={disabled}
        required={required}
        placeholder={placeholder || "MM/YYYY"}
        value={text}
        aria-invalid={invalid || undefined}
        title={invalid ? "Enter a valid month as MM/YYYY" : rest.title}
        onFocus={() => {
          setFocused(true);
          setText((t) => monthToEditText(value) || t);
        }}
        onBlur={() => {
          setFocused(false);
          commitText(text);
        }}
        onChange={(e) => {
          const masked = maskMonthDigits(e.target.value);
          setText(masked);
          setInvalid(false);
          if (masked.replace(/\D/g, "").length === 6) commitText(masked);
          else if (masked === "" && !required && value) emit("");
        }}
        className={cn(className, "pr-8", invalid && "border-red-400 ring-1 ring-red-300")}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Open month picker"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#71717A] hover:text-[#0D7A5F] disabled:opacity-40"
      >
        <CalendarDays className="h-4 w-4" />
      </button>
      {open && !disabled && typeof document !== "undefined" && createPortal(
        <span ref={popRef} style={popoverStyle(pos, 248)} className={popoverClassName}>
          <span className="mb-2 flex items-center justify-between">
            <button type="button" aria-label="Previous year" onClick={() => setViewYear((y) => y - 1)} className="rounded p-1 hover:bg-[#F4F4F5]">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-xs font-bold text-[#18181B]">{viewYear}</span>
            <button type="button" aria-label="Next year" onClick={() => setViewYear((y) => y + 1)} className="rounded p-1 hover:bg-[#F4F4F5]">
              <ChevronRight className="h-4 w-4" />
            </button>
          </span>
          <span className="grid grid-cols-3 gap-1">
            {MONTH_NAMES.map((name, i) => {
              const v = `${viewYear}-${String(i + 1).padStart(2, "0")}`;
              return (
                <button
                  key={name}
                  type="button"
                  disabled={!inRange(v)}
                  onClick={() => pick(v)}
                  className={cn(
                    "rounded-lg py-1.5 text-xs font-medium text-[#18181B] hover:bg-[#E6F4F0] disabled:opacity-30",
                    v === value && "bg-[#0D7A5F] font-bold text-white hover:bg-[#0D7A5F]",
                    v === pktCurrentMonth() && v !== value && "ring-1 ring-[#0D7A5F]"
                  )}
                >
                  {name.slice(0, 3)}
                </button>
              );
            })}
          </span>
          <span className="mt-2 flex items-center justify-between">
            <button type="button" onClick={() => pick(pktCurrentMonth())} className="text-xs font-bold text-[#0D7A5F] hover:underline">
              This month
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
              <span className="text-[10px] text-[#A1A1AA]">MM/YYYY</span>
            )}
          </span>
        </span>,
        document.body
      )}
    </span>
  );
}
