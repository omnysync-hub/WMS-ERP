export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission } from "@/lib/auth/erpActor";
import { apiErrorResponse } from "@/lib/apiError";
import { TechnicianLedgerService } from "@/lib/services/TechnicianLedgerService";

/**
 * Per-technician ledger (khata) — C6 Q2, decisions 2026-12-02.
 * Read-only view over claims + instalments + the technician sub-ledger,
 * reconciled against the technician's party balance on GL 21103.
 * Optional ?from=YYYY-MM-DD&to=YYYY-MM-DD (Pakistan days).
 */
export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const gate = await requireJobsPermission(req, [
    "jobs.view_financials",
    "accounts.view_reports",
    "accounts.view_coa",
  ]);
  if (gate.error) return gate.error;
  try {
    const params = await context.params;
    const { searchParams } = new URL(req.url);
    const parseDay = (value: string | null, endOfDay: boolean): Date | null => {
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
      const start = new Date(`${value}T00:00:00+05:00`);
      if (Number.isNaN(start.getTime())) return null;
      return endOfDay ? new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1) : start;
    };
    const ledger = await TechnicianLedgerService.getLedger(params.id, {
      from: parseDay(searchParams.get("from"), false),
      to: parseDay(searchParams.get("to"), true),
    });
    return NextResponse.json(ledger);
  } catch (err: any) {
    return apiErrorResponse(err, "GET /api/technicians/[id]/ledger");
  }
}
