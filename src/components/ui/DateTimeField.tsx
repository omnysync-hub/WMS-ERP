"use client";

/**
 * DateTimeField — "15/12/2026, 9:00 AM" everywhere, regardless of
 * browser locale. Drop-in replacement for native datetime-local input;
 * value in/out stays "YYYY-MM-DDTHH:MM" (Pakistan wall time, exactly as
 * the native input produced), onChange receives { target: { value } }
 * like DateField. Typed entry "DD/MM/YYYY H:MM AM/PM" (meridiem optional
 * = 24h); popover is a calendar plus hour/minute/AM-PM picker.
 */
import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  MONTH_NAMES,
  dateTimeToDisplay,
  dateTimeToEditText,
  maskDateTimeDigits,
  parseDateTimeText,
  pktNowDateTime,
} from "@/lib/monthTimeInput";
import { popoverClassName, popoverStyle, useFieldPopover } from "./useFieldPopover";

export interface DateTimeFieldInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    "type" | "value" | "defaultValue" | "onChange" | "lang"
  > {
  value?: string | null;
  onChange?: (e: { target: { value: string } }) => void;
}

const pad = (n: number) => String(n).padStart(2, "0");

function parts(value?: string | null) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ""));
  if (!match) return null;
  return {
    y: Number(match[1]), m: Number(match[2]) - 1, d: Number(match[3]),
    hh: Number(match[4]), mm: Number(match[5]),
    date: `${match[1]}-${match[2]}-${match[3]}`,
    time: `${match[4]}:${match[5]}`,
  };
}

export default function DateTimeField({
  value,
  onChange,
  className,
  disabled,
  required,
  min,
  max,
  placeholder,
  ...rest
}: DateTimeFieldInputProps) {
  const [text, setText] = useState(() => dateTimeToDisplay(value));
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const { wrapRef, popRef, pos } = useFieldPopover(open, setOpen, 264);

  const base = parts(value) || parts(pktNowDateTime())!;
  const [view, setView] = useState({ y: base.y, m: base.m });

  useEffect(() => {
    if (!focused) {
      setText(dateTimeToDisplay(value));
      setInvalid(false);
    }
  }, [value, focused]);

  useEffect(() => {
    if (open) {
      const b = parts(value) || parts(pktNowDateTime())!;
      setView({ y: b.y, m: b.m });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const emit = (v: string) => onChange?.({ target: { value: v } });
  const inRange = (v: string) =>
    !(min && v < String(min).slice(0, 16)) && !(max && v > String(max).slice(0, 16));

  const commitText = (raw: string) => {
    if (raw.trim() === "") {
      if (!required) {
        setInvalid(false);
        if (value) emit("");
      } else setInvalid(true);
      return;
    }
    const parsed = parseDateTimeText(raw);
    if (!parsed || !inRange(parsed)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) emit(parsed);
  };

  const pick = (v: string) => {
    setInvalid(false);
    setText(dateTimeToDisplay(v));
    if (v !== value) emit(v);
  };

  const days = useMemo(() => {
    const first = new Date(Date.UTC(view.y, view.m, 1));
    const startOffset = (first.getUTCDay() + 6) % 7;
    const count = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
    const cells: Array<string | null> = [];
    for (let i = 0; i < startOffset; i++) cells.push(null);
    for (let d = 1; d <= count; d++) {
      cells.push(`${view.y}-${pad(view.m + 1)}-${pad(d)}`);
    }
    return cells;
  }, [view]);

  const moveMonth = (delta: number) =>
    setView((v) => {
      const total = v.y * 12 + v.m + delta;
      return { y: Math.floor(total / 12), m: ((total % 12) + 12) % 12 };
    });

  const curPm = base.hh >= 12;
  const curH12 = base.hh % 12 === 0 ? 12 : base.hh % 12;
  const pickTime = (h12: number, min: number, pm: boolean) => {
    let h = h12 % 12;
    if (pm) h += 12;
    pick(`${base.date}T${pad(h)}:${pad(min)}`);
  };

  const fullWidth = /\bw-full\b/.test(className || "");
  const chip = (active: boolean) =>
    cn(
      "rounded-lg py-1 text-xs font-medium text-[#18181B] hover:bg-[#E6F4F0]",
      active && "bg-[#0D7A5F] font-bold text-white hover:bg-[#0D7A5F]"
    );

  return (
    <span ref={wrapRef} className={cn("relative", fullWidth ? "block w-full" : "inline-block")}>
      <input
        {...rest}
        type="text"
        autoComplete="off"
        disabled={disabled}
        required={required}
        placeholder={placeholder || "DD/MM/YYYY 9:00 AM"}
        value={text}
        aria-invalid={invalid || undefined}
        title={invalid ? "Enter a valid date & time, e.g. 15/12/2026 9:00 AM" : rest.title}
        onFocus={() => {
          setFocused(true);
          setText((t) => dateTimeToEditText(value) || t);
        }}
        onBlur={() => {
          setFocused(false);
          commitText(text);
        }}
        onChange={(e) => {
          const masked = maskDateTimeDigits(e.target.value);
          setText(masked);
          setInvalid(false);
          if (masked === "" && !required && value) emit("");
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") commitText(text);
        }}
        className={cn(className, "pr-8", invalid && "border-red-400 ring-1 ring-red-300")}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label="Open date and time picker"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#71717A] hover:text-[#0D7A5F] disabled:opacity-40"
      >
        <CalendarDays className="h-4 w-4" />
      </button>
      {open && !disabled && typeof document !== "undefined" && createPortal(
        <span ref={popRef} style={popoverStyle(pos, 264)} className={popoverClassName}>
          <span className="mb-2 flex items-center justify-between">
            <button type="button" aria-label="Previous month" onClick={() => moveMonth(-1)} className="rounded p-1 hover:bg-[#F4F4F5]">
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-xs font-bold text-[#18181B]">
              {MONTH_NAMES[view.m]} {view.y}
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
                  disabled={!inRange(`${iso}T${base.time}`)}
                  onClick={() => pick(`${iso}T${base.time}`)}
                  className={cn(
                    "rounded-lg py-1.5 text-xs font-medium text-[#18181B] hover:bg-[#E6F4F0] disabled:opacity-30",
                    iso === base.date && "bg-[#0D7A5F] font-bold text-white hover:bg-[#0D7A5F]"
                  )}
                >
                  {Number(iso.slice(8, 10))}
                </button>
              )
            )}
          </span>
          <span className="mb-1 mt-2 block text-[10px] font-semibold uppercase tracking-wide text-[#71717A]">Hour</span>
          <span className="grid grid-cols-6 gap-0.5">
            {[12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((h) => (
              <button key={h} type="button" onClick={() => pickTime(h, base.mm, curPm)} className={chip(h === curH12)}>
                {h}
              </button>
            ))}
          </span>
          <span className="mt-1 grid grid-cols-6 gap-0.5">
            {[0, 15, 30, 45].map((m) => (
              <button key={m} type="button" onClick={() => pickTime(curH12, m, curPm)} className={chip(m === base.mm)}>
                {pad(m)}
              </button>
            ))}
            <button type="button" onClick={() => pickTime(curH12, base.mm, false)} className={chip(!curPm)}>AM</button>
            <button type="button" onClick={() => pickTime(curH12, base.mm, true)} className={chip(curPm)}>PM</button>
          </span>
          <span className="mt-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                pick(pktNowDateTime());
                setOpen(false);
              }}
              className="text-xs font-bold text-[#0D7A5F] hover:underline"
            >
              Now (PKT)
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
              <button type="button" onClick={() => setOpen(false)} className="text-xs font-bold text-[#0D7A5F] hover:underline">
                Done
              </button>
            )}
          </span>
        </span>,
        document.body
      )}
    </span>
  );
}
