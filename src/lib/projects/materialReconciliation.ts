/**
 * Material reconciliation — pure quantities for one ProjectMaterialRequest
 * (module 06, client meeting 2026-12-24).
 *
 * Client chain: supervisor requests -> AM accepts -> store issues from a
 * named warehouse product (partial allowed; shortfall goes to a PR raised
 * by the storekeeper) -> signed DC = delivered -> supervisor posts daily
 * usage -> MIR approves the USED/installed qty -> remaining
 * (issued - used - returned) is returned to store and store confirms.
 *
 * `qty` on the request is the originally requested/accepted quantity and
 * is NEVER mutated by partial issue/return (the old partial-return code
 * shrank it, destroying the issued figure). Every other figure is a
 * cumulative counter kept in step with its row table:
 *   qtyIssued    <- ProjectMaterialIssue rows (one per DC)
 *   qtyDelivered <- signed-DC confirmations
 *   qtyUsed      <- ProjectMaterialUsage rows (daily, incl. wastage)
 *   qtyReturned  <- ProjectMaterialReturn rows CONFIRMED by store
 * Legacy rows (pre-module-06) have zero counters: issued/delivered are
 * then derived from status so old installed/returned rows still read
 * correctly instead of showing a phantom on-site balance.
 */

export const MATERIAL_STATUSES = [
  "pending_am",
  "pending_pm", // legacy: raised before AM-accept; decidable by AM/manage
  "am_accepted",
  "pm_approved", // legacy: PM-approved before AM-accept; store queue
  "rejected",
  "awaiting_pr", // shortfall PR raised, nothing issued yet
  "partially_issued", // some issued, balance still owed (stock or PR)
  "issued",
  "purchased",
  "delivered",
  "installed",
  "returned",
] as const;

export type MaterialStatus = (typeof MATERIAL_STATUSES)[number];

/** Statuses the store may issue a (further) DC from. */
export const MATERIAL_STORE_QUEUE_STATUSES: readonly string[] = [
  "am_accepted",
  "pm_approved",
  "awaiting_pr",
  "partially_issued",
];

/** Statuses still waiting for the AM decision. */
export const MATERIAL_PENDING_DECISION_STATUSES: readonly string[] = [
  "pending_am",
  "pending_pm",
];

const EPS = 0.0001;
export const round3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export interface MaterialQuantities {
  /** Originally requested/accepted qty. Never mutated after creation. */
  qtyRequested: number;
  qtyIssued: number;
  qtyDelivered: number;
  /** Used + wastage, from daily usage rows. */
  qtyUsed: number;
  qtyWastage: number;
  /** Confirmed back into store (unconfirmed return requests excluded). */
  qtyReturned: number;
  /** Accepted but not yet issued: what store still owes site. */
  qtyToIssue: number;
  /** Delivered, not used, not returned: physically on site. */
  qtyOnSite: number;
  /** Issued but not yet signed for. */
  qtyInTransit: number;
  /** used + returned == issued (within rounding) and fully issued. */
  reconciled: boolean;
}

export function materialQuantities(
  request: Record<string, unknown> | null | undefined,
  usageRows?: Array<Record<string, unknown>> | null
): MaterialQuantities {
  const r = request || {};
  const qtyRequested = round3(num(r.qty));
  const status = String(r.status || "");
  let qtyIssued = round3(num(r.qtyIssued));
  let qtyDelivered = round3(num(r.qtyDelivered));
  // Legacy derivation: rows issued before counters existed.
  if (qtyIssued <= EPS && ["issued", "purchased", "delivered", "installed"].includes(status)) {
    qtyIssued = qtyRequested;
  }
  if (qtyDelivered <= EPS && ["delivered", "installed"].includes(status)) {
    qtyDelivered = qtyIssued;
  }
  let qtyUsed = round3(num(r.qtyUsed));
  let qtyWastage = 0;
  if (usageRows && usageRows.length) {
    // Rows are the source of truth when the caller loaded them.
    qtyUsed = round3(
      usageRows.reduce((s, u) => s + num(u.qtyUsed) + num(u.wastageQty), 0)
    );
    qtyWastage = round3(usageRows.reduce((s, u) => s + num(u.wastageQty), 0));
  }
  let qtyReturned = round3(num(r.qtyReturned));
  if (qtyReturned <= EPS && status === "returned" && qtyIssued <= EPS) {
    // Legacy full return before counters: nothing was ever counted issued.
    qtyReturned = 0;
  }
  const qtyToIssue = round3(Math.max(0, qtyRequested - qtyIssued));
  const qtyOnSite = round3(Math.max(0, qtyDelivered - qtyUsed - qtyReturned));
  const qtyInTransit = round3(Math.max(0, qtyIssued - qtyDelivered));
  const reconciled =
    qtyToIssue <= EPS &&
    qtyInTransit <= EPS &&
    Math.abs(qtyIssued - qtyUsed - qtyReturned) <= 0.001;
  return {
    qtyRequested,
    qtyIssued,
    qtyDelivered,
    qtyUsed,
    qtyWastage,
    qtyReturned,
    qtyToIssue,
    qtyOnSite,
    qtyInTransit,
    reconciled,
  };
}

/**
 * Status after a quantity movement. Terminal/decision statuses are the
 * caller's; this only derives the fulfilment leg so partial issue,
 * delivery, usage and final return cannot disagree about the label.
 */
export function deriveMaterialStatus(
  current: string,
  q: MaterialQuantities,
  opts: { purchased?: boolean; mirApproved?: boolean; shortfallPrOpen?: boolean } = {}
): string {
  if (["rejected", "pending_am", "pending_pm"].includes(current)) return current;
  if (q.qtyIssued <= EPS) {
    return opts.shortfallPrOpen ? "awaiting_pr" : current === "awaiting_pr" ? "am_accepted" : current;
  }
  if (q.qtyToIssue > EPS) return "partially_issued";
  // Fully issued.
  if (q.reconciled && q.qtyReturned > EPS && q.qtyUsed <= EPS) return "returned";
  if (opts.mirApproved) return "installed";
  if (q.qtyDelivered >= q.qtyIssued - EPS) return "delivered";
  return opts.purchased ? "purchased" : "issued";
}

/** Completion gate line for one request, or null when it may complete. */
export function materialCompletionBlocker(
  request: Record<string, unknown>
): string | null {
  const status = String(request.status || "");
  if (["rejected", "returned"].includes(status)) return null;
  const q = materialQuantities(request);
  const title = String(request.title || "Material");
  const unit = String(request.unit || "");
  if (MATERIAL_PENDING_DECISION_STATUSES.includes(status)) {
    return `Material '${title}' is still waiting for AM acceptance`;
  }
  if (["am_accepted", "pm_approved", "awaiting_pr"].includes(status) && q.qtyIssued <= EPS) {
    return `Material '${title}' was accepted but never issued by store (${q.qtyRequested} ${unit} outstanding)`;
  }
  if (q.qtyToIssue > EPS) {
    return `Material '${title}' is only partially issued (${q.qtyIssued} of ${q.qtyRequested} ${unit}); issue the balance or close the shortfall`;
  }
  if (!request.signedDcUrl || q.qtyInTransit > EPS) {
    return `Material '${title}' has no signed DC for the full issued qty (${q.qtyDelivered} of ${q.qtyIssued} ${unit} signed for)`;
  }
  if (request.mirStatus !== "approved") {
    return `Material '${title}' is not MIR-approved for the used qty (MIR: ${request.mirStatus || "pending"})`;
  }
  if (!q.reconciled) {
    if (request.varianceApprovedBy && String(request.varianceNote || "").trim()) return null;
    return `Material '${title}' is not reconciled: issued ${q.qtyIssued}, used ${q.qtyUsed}, returned ${q.qtyReturned} ${unit} — return the remaining ${q.qtyOnSite} ${unit} to store or record an AM/PM-approved variance`;
  }
  return null;
}
