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
 * "Cannot" and must remain 500s. An explicit `err.code` always wins.
 */
export function apiErrorResponse(err: any, logLabel: string): NextResponse {
  const message = String(err?.message || "Request failed.");

  // Never leak raw Prisma / invocation internals.
  if (/prisma|invocation/i.test(message)) {
    console.error(`${logLabel}:`, err);
    return NextResponse.json(
      { error: "The request could not be completed. Check the entries and try again." },
      { status: 500 }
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

  let status = 500;
  if (/segregation of duties/i.test(message) || /forbidden|not allowed|permission/i.test(message)) {
    status = 403;
  } else if (/not found/i.test(message)) {
    status = 404;
  } else if (
    /must be|is required|choose |at least one|already|no longer|over-receive|over receive|approved_for_payment|switched off|exceed|negative|fully paid|locked/i.test(
      message
    ) ||
    /cannot/.test(message) ||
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
