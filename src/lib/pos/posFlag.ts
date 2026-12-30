import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

/** POS hide flag (client decision 2026-12-24): AppSetting pos_enabled,
 *  absent/false = POS hidden and its write APIs refuse. Toggle lives on
 *  Settings -> Accounting (set_pos_flag). History/register reads stay
 *  open so POS history remains auditable while hidden, but the live
 *  catalog (products + costPrice + customer directory/phones) is
 *  closed with the flag (QA 2026-12-25 P1-3). */
export async function isPosEnabled(): Promise<boolean> {
  const row = await (prisma as any).appSetting
    .findUnique({ where: { key: "pos_enabled" } })
    .catch(() => null);
  return row?.value === true;
}

export async function posWriteGuard(): Promise<NextResponse | null> {
  if (await isPosEnabled()) return null;
  return NextResponse.json(
    {
      error:
        "POS is currently hidden. Counter sales run through Estimates & Quotations / Sales. An admin can re-enable POS in Settings -> Accounting.",
      code: "POS_DISABLED",
    },
    { status: 403 }
  );
}

/** Catalog reads are closed while POS is hidden (same 403 shape). */
export const posCatalogGuard = posWriteGuard;
