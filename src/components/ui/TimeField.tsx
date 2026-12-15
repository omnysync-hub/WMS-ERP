"use client";

/**
 * TimeField — "9:00 AM" everywhere, regardless of browser locale.
 * Drop-in replacement for native time input; value in/out stays
 * "HH:MM" (24h), onChange receives { target: { value } } like DateField.
 * Typed entry accepts "9:00 AM" or 24h "17:30"; popover picks
 * hour / minute / AM-PM. "Now" is Pakistan time.
 */
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { parseTimeText, pktNowTime, timeToDisplay } from "@/lib/monthTimeInput";
import { popoverClassName, popoverStyle, useFieldPopover } from "./useFieldPopover";

export interface TimeFieldInputProps
  extends Omit<
    React.InputHTMLAttributes<HTMLInputElement>,
    "type" | "value" | "defaultValue" | "onChange" | "lang"
  > {
  value?: string | null;
  onChange?: (e: { target: { value: string } }) => void;
}

const pad = (n: number) => String(n).padStart(2, "0");

export default function TimeField({
  value,
  onChange,
  className,
  disabled,
  required,
  min,
  max,
  placeholder,
  ...rest
}: TimeFieldInputProps) {
  const [text, setText] = useState(() => timeToDisplay(value));
  const [focused, setFocused] = useState(false);
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const { wrapRef, popRef, pos } = useFieldPopover(open, setOpen, 248);

  useEffect(() => {
    if (!focused) {
      setText(timeToDisplay(value));
      setInvalid(false);
    }
  }, [value, focused]);

  const emit = (v: string) => onChange?.({ target: { value: v } });
  const inRange = (v: string) =>
    !(min && v < String(min).slice(0, 5)) && !(max && v > String(max).slice(0, 5));

  const commitText = (raw: string) => {
    if (raw.trim() === "") {
      if (!required) {
        setInvalid(false);
        if (value) emit("");
      } else setInvalid(true);
      return;
    }
    const parsed = parseTimeText(raw);
    if (!parsed || !inRange(parsed)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setText(timeToDisplay(parsed));
    if (parsed !== value) emit(parsed);
  };

  const pick = (v: string) => {
    setInvalid(false);
    setText(timeToDisplay(v));
    if (v !== value) emit(v);
  };

  // Popover draft parts, seeded from current value (or 9:00 AM).
  const current = /^(\d{2}):(\d{2})/.exec(String(value || ""));
  const curH24 = current ? Number(current[1]) : 9;
  const curMin = current ? Number(current[2]) : 0;
  const curPm = curH24 >= 12;
  const curH12 = curH24 % 12 === 0 ? 12 : curH24 % 12;

  const pickParts = (h12: number, min: number, pm: boolean) => {
    let h = h12 % 12;
    if (pm) h += 12;
    pick(`${pad(h)}:${pad(min)}`);
  };

  const fullWidth = /\bw-full\b/.test(className || "");
  const chip = (active: boolean) =>
    cn(
      "rounded-lg py-1.5 text-xs font-medium text-[#18181B] hover:bg-[#E6F4F0]",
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
        placeholder={placeholder || "9:00 AM"}
        value={text}
        aria-invalid={invalid || undefined}
        title={invalid ? "Enter a valid time, e.g. 9:00 AM" : rest.title}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          commitText(text);
        }}
        onChange={(e) => {
          setText(e.target.value);
          setInvalid(false);
          if (e.target.value === "" && !required && value) emit("");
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
        aria-label="Open time picker"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#71717A] hover:text-[#0D7A5F] disabled:opacity-40"
      >
        <Clock className="h-4 w-4" />
      </button>
      {open && !disabled && typeof document !== "undefined" && createPortal(
        <span ref={popRef} style={popoverStyle(pos, 248)} className={popoverClassName}>
          <span className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-[#71717A]">Hour</span>
          <span className="grid grid-cols-6 gap-0.5">
            {[12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((h) => (
              <button key={h} type="button" onClick={() => pickParts(h, curMin, curPm)} className={chip(h === curH12)}>
                {h}
              </button>
            ))}
          </span>
          <span className="mb-1 mt-2 block text-[10px] font-semibold uppercase tracking-wide text-[#71717A]">Minute</span>
          <span className="grid grid-cols-4 gap-0.5">
            {[0, 15, 30, 45].map((m) => (
              <button key={m} type="button" onClick={() => pickParts(curH12, m, curPm)} className={chip(m === curMin)}>
                {pad(m)}
              </button>
            ))}
          </span>
          <span className="mt-2 grid grid-cols-2 gap-0.5">
            <button type="button" onClick={() => pickParts(curH12, curMin, false)} className={chip(!curPm)}>AM</button>
            <button type="button" onClick={() => pickParts(curH12, curMin, true)} className={chip(curPm)}>PM</button>
          </span>
          <span className="mt-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => {
                pick(pktNowTime());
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
