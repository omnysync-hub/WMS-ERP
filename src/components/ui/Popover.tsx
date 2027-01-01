"use client";

/**
 * A button that opens a small panel under it: export choices, a date range,
 * a short explanation. Closes on Escape or a click outside. Clicks inside a
 * calendar opened from the panel count as inside.
 */
import React, { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { look } from "@/components/ui/Look";

export default function Popover({ button, children, align = "right", className, buttonClass }: {
  button: React.ReactNode;
  children: React.ReactNode | ((close: () => void) => React.ReactNode);
  align?: "left" | "right";
  className?: string;
  buttonClass?: string;
}) {
  const [open, setOpen] = useState(false);
  const inside = useRef(false);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const down = () => {
      if (!inside.current) setOpen(false);
      inside.current = false;
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  return (
    <span className="relative inline-block" onPointerDownCapture={() => { inside.current = true; }}>
      <button ref={buttonRef} type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={buttonClass || look.btn}>{button}</button>
      {open && (
        <span className={cn("absolute top-full z-40 mt-1.5 block w-64 max-w-[calc(100vw-2rem)] rounded-[14px] border border-[#E9EAEE] bg-white p-2 shadow-lg", align === "right" ? "right-0 max-sm:left-0 max-sm:right-auto" : "left-0", className)}>
          {typeof children === "function" ? children(() => setOpen(false)) : children}
        </span>
      )}
    </span>
  );
}

/** One line in the panel. */
export const popItem = "flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-[#27272A] transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] disabled:opacity-50";
