"use client";

/**
 * The 3-dot menu at the end of a row or card. The one next step stays a visible
 * button beside it; everything else lives here. Drawn at the top of the page so
 * a card or table with hidden overflow can never cut it off.
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreVertical } from "lucide-react";
import { cn } from "@/lib/utils";

export interface RowMenuItem {
  label: string;
  onClick: () => void;
  /** One short line under the label, only where the label alone is not enough. */
  hint?: string;
  disabled?: boolean;
  danger?: boolean;
}

const WIDTH = 224;

export default function RowMenu({ label, items, className }: {
  /** What the menu belongs to, for screen readers: "Actions for R1". */
  label: string;
  items: Array<RowMenuItem | false | null | undefined>;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Destructive actions always sit last, away from the everyday ones.
  const all = items.filter(Boolean) as RowMenuItem[];
  const list = [...all.filter((i) => !i.danger), ...all.filter((i) => i.danger)];

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !menuRef.current) return;
    const b = buttonRef.current.getBoundingClientRect();
    const h = menuRef.current.offsetHeight;
    const below = b.bottom + 6 + h <= window.innerHeight - 8;
    setPos({
      top: below ? b.bottom + 6 : Math.max(8, b.top - 6 - h),
      left: Math.min(Math.max(8, b.right - WIDTH), window.innerWidth - WIDTH - 8),
    });
    menuRef.current.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !buttonRef.current?.contains(t)) close();
    };
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    if (buttons.length === 0) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? buttons.length - 1
      : (at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  };

  if (list.length === 0) return null;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        title="More actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => { setPos(null); setOpen((v) => !v); }}
        className={cn(
          "h-9 w-9 shrink-0 rounded-lg inline-flex items-center justify-center text-[#52525B] hover:bg-[#F4F4F5] hover:text-[#18181B] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]",
          open && "bg-[#F4F4F5] text-[#18181B]",
          className
        )}
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          onKeyDown={onKeyDown}
          style={{ width: WIDTH, top: pos?.top ?? 0, left: pos?.left ?? 0, opacity: pos ? 1 : 0 }}
          className="fixed z-50 rounded-xl border border-[#E4E4E7] bg-white py-1.5 shadow-lg"
        >
          {list.map((it, i) => (
            <React.Fragment key={it.label}>
              {it.danger && i > 0 && !list[i - 1].danger && <div role="separator" className="my-1.5 border-t border-[#F4F4F5]" />}
              <button
                type="button"
                role="menuitem"
                disabled={it.disabled}
                onClick={() => { setOpen(false); buttonRef.current?.focus({ preventScroll: true }); it.onClick(); }}
                className={cn(
                  "w-full px-3.5 py-2 text-left text-sm hover:bg-[#F4F4F5] focus:outline-none focus-visible:bg-[#F4F4F5] disabled:opacity-50 disabled:hover:bg-transparent",
                  it.danger ? "text-rose-700" : "text-[#27272A]"
                )}
              >
                {it.label}
                {it.hint && <span className="block text-xs text-[#71717A] mt-0.5">{it.hint}</span>}
              </button>
            </React.Fragment>
          ))}
        </div>,
        document.body
      )}
    </>
  );
}
