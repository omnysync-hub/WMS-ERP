"use client";

import React from "react";
import { cn } from "@/lib/utils";

/** An on/off switch. Say what it turns on in the label. */
export default function Switch({ on, onChange, label, disabled, title }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean; title?: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={title} disabled={disabled} onClick={() => onChange(!on)} className="inline-flex h-9 shrink-0 items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] disabled:opacity-50">
      <span aria-hidden className={cn("flex h-6 w-[42px] items-center rounded-full p-[3px] transition-colors", on ? "bg-[#0D7A5F]" : "bg-[#A9AEB9]")}>
        <span className={cn("h-[18px] w-[18px] rounded-full bg-white transition-transform", on && "translate-x-[18px]")} />
      </span>
    </button>
  );
}
