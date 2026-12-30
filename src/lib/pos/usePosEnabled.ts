"use client";
import { useEffect, useState } from "react";

/** POS visibility from AppSetting pos_enabled (absent = hidden).
 *  Default false so POS never flashes before the flag loads. */
export function usePosEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/estimates?view=pos-flag")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled) setEnabled(d?.posEnabled === true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return enabled;
}
