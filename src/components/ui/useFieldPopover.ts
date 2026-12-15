"use client";

/**
 * Shared popover plumbing for MonthField / TimeField / DateTimeField,
 * mirroring DateField: body portal, fixed positioning clamped to the
 * viewport, flipped above the field when space below is short, closes on
 * outside click / Escape.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export function useFieldPopover(open: boolean, setOpen: (o: boolean) => void, popWidth: number) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useEffect(() => {
    if (!open) return;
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
      const popW = Math.min(popWidth, window.innerWidth - 16);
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
  }, [open, popWidth]);

  return { wrapRef, popRef, pos };
}

export const popoverClassName =
  "z-[120] block rounded-xl border border-[#E4E4E7] bg-white p-3 shadow-xl";

export function popoverStyle(
  pos: { top: number; left: number } | null,
  width: number
): React.CSSProperties {
  return {
    position: "fixed",
    top: pos?.top ?? -9999,
    left: pos?.left ?? -9999,
    width: `min(${width}px, calc(100vw - 16px))`,
    visibility: pos ? "visible" : "hidden",
  };
}
