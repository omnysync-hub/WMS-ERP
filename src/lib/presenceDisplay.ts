/**
 * Display helpers for technician presence on the job-assign surfaces
 * (Fast Job Intake picker, dispatch board, reassign drawer).
 *
 * Presence comes from GET /api/technicians' `presence` block, which is
 * computed from the unified attendance layer: biometric machine punches
 * (DevicePunch) merged with app punches (AttendanceLog). Presence is
 * information for the assigner — it is never a block on assigning.
 */

export interface TechPresence {
  present: boolean;
  checkedOut: boolean;
  /** PKT "9:48 AM" string for the first check-in, when present. */
  firstCheckInTime: string | null;
  /** "machine" | "app" | "both" | null — source of the check-in punch. */
  source: string | null;
  sources: string[];
}

/** Normalise a technician record's presence (falls back to the legacy
 *  isCheckedIn flag for payloads that predate the presence block). */
export function techPresence(t: any): TechPresence {
  const p = t?.presence;
  if (p) {
    return {
      present: Boolean(p.present),
      checkedOut: Boolean(p.checkedOut),
      firstCheckInTime: p.firstCheckInTime ?? null,
      source: p.source ?? null,
      sources: Array.isArray(p.sources) ? p.sources : [],
    };
  }
  return {
    present: Boolean(t?.isCheckedIn),
    checkedOut: false,
    firstCheckInTime: null,
    source: null,
    sources: [],
  };
}

export function presenceSourceLabel(p: TechPresence): string | null {
  switch (p.source) {
    case "machine":
      return "Machine";
    case "app":
      return "App";
    case "both":
      return "Machine + App";
    default:
      return null;
  }
}

/** One-line presence summary: "Present · In 9:48 AM · Machine",
 *  "Checked out · In 9:48 AM", or "Not punched in". */
export function presenceLine(t: any): string {
  const p = techPresence(t);
  const src = presenceSourceLabel(p);
  if (p.present) {
    return `Present · In ${p.firstCheckInTime ?? "—"}${src ? ` · ${src}` : ""}`;
  }
  if (p.checkedOut) {
    return `Checked out${p.firstCheckInTime ? ` · In ${p.firstCheckInTime}` : ""}`;
  }
  return "Not punched in";
}

/** Present technicians first, then A–Z — so the assigner picks from who
 *  is actually here, while everyone stays visible and assignable. */
export function sortPresentFirst<T extends { name?: string | null }>(list: T[]): T[] {
  return [...list].sort((a, b) => {
    const pa = techPresence(a).present ? 0 : 1;
    const pb = techPresence(b).present ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return (a.name || "").localeCompare(b.name || "");
  });
}
