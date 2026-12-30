import { NextResponse } from "next/server";

/**
 * Shared API error classifier for route catch blocks.
 *
 * Business-rule rejections thrown by the service layer are the caller's to
 * fix — they must surface as 4xx with their message, not as a bare 500
 * (which clients render as "server is busy" and users report as crashes).
 * Genuine server faults stay 500, and raw Prisma/invocation messages are
 * never leaked to the client.
 *
 * Unifies the two patterns that grew independently in the accounts route
 * (message-prefix rules) and the procurement route (status mapping). The
 * case-sensitive `cannot` check is deliberate: service messages use
 * lowercase "cannot" mid-sentence, while JS TypeErrors start with capital
 * "Cannot" and must remain 500s. Capital-"Cannot" SERVICE messages are
 * recognised separately below, by domain verb ("Cannot complete/verify/
 * issue/add/remove/… — "add" was missing, so add_service on a Cancelled
 * job surfaced as a 500, Jobs QA 2026-12-14), with the one runtime collision ("Cannot assign to read only
 * property") explicitly excluded — runtime phrasings (read/set/convert/
 * create properties, access before initialization, …) never match.
 *
 * An explicit `err.code` always wins: services mark deliberate business
 * blocks with a SCREAMING_SNAKE code (FEEDBACK_REQUIRED, JOB_NOT_ASSIGNED,
 * LATE_CLAIM_UNAPPROVED, …), and BUSINESS_ERROR_CODES maps those to their
 * status before any message matching runs. Prisma codes (P####) and
 * infrastructure codes are never in the map, so a coded fault stays 500
 * unless its message independently classifies as a business rejection.
 */
export function apiErrorResponse(err: any, logLabel: string): NextResponse {
  const message = String(err?.message || "Request failed.");

  // Never leak raw Prisma / invocation internals.
  if (/prisma|invocation/i.test(message)) {
    console.error(`${logLabel}:`, err);
    return NextResponse.json(
      { error: "The request could not be completed. Check the entries and try again." },
      { status: 400 }
    );
  }

  // Session-check infrastructure failure (middleware / auth layer): the
  // client must treat this as transient, never as a logout.
  if (err?.code === "SESSION_CHECK_UNAVAILABLE" || /SESSION_CHECK_UNAVAILABLE/.test(message)) {
    return NextResponse.json(
      { error: "Session check temporarily unavailable. Please retry.", code: "SESSION_CHECK_UNAVAILABLE" },
      { status: 503, headers: { "Retry-After": "3" } }
    );
  }

  // Deliberate business blocks carry an explicit code from the service
  // layer — it decides the status outright (the hisaab route returns
  // LATE_CLAIM_UNAPPROVED by hand for the same block the jobs service now
  // throws with that code; both surfaces must agree).
  const BUSINESS_ERROR_CODES: Record<string, number> = {
    FEEDBACK_REQUIRED: 400,
    JOB_NOT_ASSIGNED: 400,
    JOB_NOT_IN_PROGRESS: 400,
    REQUEST_PRODUCT_MISMATCH: 400,
    LATE_CLAIM_UNAPPROVED: 400,
    STOCK_NOT_RETURNED: 400,
    CASH_PENDING: 400,
    JOB_NOT_COMPLETED_FOR_CLEARANCE: 400,
    MISPLACED_SERVICE_ITEM: 400,
    MISPLACED_JOB_FINALIZED: 400,
    DEPOSIT_ACCOUNT_UNMAPPED: 400,
    INSUFFICIENT_FUNDS: 400,
    SERVICE_REMOVAL_OVER_COLLECTED: 400,
    BILLING_LOCKED_AFTER_TECH_COLLECTION: 400,
    FOC_AFTER_COLLECTION: 400,
  };
  if (err?.code && BUSINESS_ERROR_CODES[err.code]) {
    return NextResponse.json(
      { error: message, code: err.code },
      { status: BUSINESS_ERROR_CODES[err.code] }
    );
  }

  let status = 500;
  if (
    /segregation of duties/i.test(message) ||
    /forbidden|not allowed|permission/i.test(message) ||
    /not assigned to this job/i.test(message)
  ) {
    status = 403;
  } else if (/not found/i.test(message)) {
    status = 404;
  } else if (
    /must be|is required|choose |at least one|already|no longer|over-receive|over receive|approved_for_payment|switched off|exceed|negative|fully paid|locked/i.test(
      message
    ) ||
    /cannot/.test(message) ||
    // Capital-"Cannot" service blocks, by domain verb. Runtime errors
    // never use these verbs after "Cannot" (the single collision,
    // "Cannot assign to read only property", is excluded explicitly).
    /^Cannot (complete|verify|start|pause|resume|reassign|change|issue|record|finalize|cancel|approve|reject|clear|disapprove|add|remove)\b/.test(
      message
    ) ||
    /^Cannot assign (?!to read only property)/.test(message) ||
    // Concurrency conflicts the service asks the caller to retry.
    /refresh and (retry|try again)/i.test(message) ||
    // Entity-belongs-to-another-job mismatches.
    /does not belong|belongs to a different|do not belong/i.test(message) ||
    // Restriction / nothing-to-do / advisory business phrasings.
    /can only be |^Only |second person must|was sent by you|no pending|nothing to (request|discount)|needs no approval|before finalizing|same as the current rate|inactive\/disabled|group account|not saved:|^Please |^Insufficient |instead\.$|\bFOC job\b|Free-of-Charge job/i.test(
      message
    ) ||
    // Service validation style: "Invalid payment date.", "Invalid
    // send-back target status …" — the noun guard keeps RangeError's
    // "Invalid time value" and SyntaxError's "Invalid or unexpected
    // token" on the 500 side.
    /^Invalid [^.]*\b(date|status|target)\b/.test(message) ||
    // Terse validation style: "jobIds required", "newTechnicianId required".
    /\brequired\.?$/.test(message) ||
    /^(Posting|Reversal) rejected|rejected:/.test(message)
  ) {
    status = 400;
  }

  if (status === 500) {
    console.error(`${logLabel}:`, err);
  }
  return NextResponse.json(
    { error: message, ...(err?.code ? { code: err.code } : {}) },
    { status }
  );
}
