export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireJobsPermission, requireOfficePermission } from "@/lib/auth/erpActor";
import { canSeeCustomerContact, stripCustomerContact } from "@/lib/auth/exposure";
import { AuditService } from "@/lib/services/AuditService";
import {
  branchScopeOrError,
  branchWhere,
} from "@/app/api/dashboards/_branchScope";

/**
 * Multi-branch decision (contract default, configurable): customers are
 * SHARED company-wide — one customer record serves every branch, so the
 * directory itself carries NO branch filter and creates stamp nothing.
 * Only the branch-owned counts hanging off each customer (jobs,
 * projects, ledger entries) are restricted to the selected branch.
 */

/**
 * Duplicate-phone matching key: the LAST 10 digits of a number.
 * A local number "03001234567" and its legacy international form "+92 300 1234567"
 * (digits "923001234567") share the same last-10 key "3001234567", so pre-existing
 * +92-format rows are matched too — the old full-number substring check missed them.
 * NOTE: src/app/api/setup/route.ts carries the same helper for the bulk import;
 * keep the two in sync.
 */
function phoneMatchKey(value: string): string {
  const digits = String(value).replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/** First customer whose stored phone (digits only; may hold "primary / secondary") contains the key. */
async function findCustomerByPhoneKey(
  key: string
): Promise<{ id: string; name: string; phone: string } | null> {
  if (!key) return null;
  const rows = await prisma.$queryRaw<Array<{ id: string; name: string; phone: string }>>`
    SELECT "id", "name", "phone" FROM "Customer"
    WHERE regexp_replace("phone", '[^0-9]', '', 'g') LIKE ${"%" + key + "%"}
    LIMIT 1`;
  return rows[0] ?? null;
}

export async function GET(req: NextRequest) {
  try {
    // QA 2026-12-14 (P1): technicians held jobs.view_directory and could
    // enumerate every customer's phone/address. The directory is an
    // office surface (job creation / billing / dispatch); a technician
    // sees customer contact only on jobs assigned to them (jobs APIs).
    const gate = await requireOfficePermission(req, "jobs.view_directory");
    if (gate.error) return gate.error;
    const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
    if (branchError) return branchError;
    const bw = branchWhere(scope);
    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search");

    const where: any = {};
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { name: { contains: q } },
        { phone: { contains: q } },
        { addressText: { contains: q } },
      ];
    }

    // Pagination (backward-compatible, scaling fix 2026-12-14): bare-array
    // response preserved; ?limit= (default 500, max 1000) + ?cursor=<last
    // customer id> page newest-first, paging state in X-Total-Count /
    // X-Has-More / X-Next-Cursor headers. Callers passing nothing get the
    // 500 most recent matches — identical until the set grows past 500.
    const rawLimit = parseInt(searchParams.get("limit") || "500", 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 500, 1), 1000);
    const cursor = searchParams.get("cursor");
    const [page, totalCount] = await Promise.all([
      prisma.customer.findMany({
        where,
        include: {
          _count: {
            select: {
              jobs: { where: bw },
              projects: { where: bw },
              customerLedgerEntries: { where: bw },
            },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      prisma.customer.count({ where }),
    ]);
    const hasMore = page.length > limit;
    const customers = hasMore ? page.slice(0, limit) : page;

    const visibleCustomers = canSeeCustomerContact(gate.actor)
      ? customers
      : customers.map((c) => stripCustomerContact(c));
    return NextResponse.json(visibleCustomers, {
      headers: {
        "X-Total-Count": String(totalCount),
        "X-Has-More": hasMore ? "true" : "false",
        ...(hasMore ? { "X-Next-Cursor": customers[customers.length - 1].id } : {}),
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    // Customer creation has its own permission (jobs.create_customer,
    // defaults mirror jobs.create_job) so it can be granted/revoked
    // independently of job intake; legacy create_job holders keep access.
    const gate = await requireJobsPermission(req, ["jobs.create_customer", "jobs.create_job"]);
    if (gate.error) return gate.error;
    const body = await req.json();
    const { name, phone, secPhone, email, addressText, lat, lng } = body;

    if (
      typeof name !== "string" || !name.trim() || name.trim().length > 160 ||
      typeof phone !== "string" || !phone.trim() ||
      typeof addressText !== "string" || !addressText.trim() || addressText.trim().length > 1000
    ) {
      return NextResponse.json(
        { error: "Customer name, phone number, and address are required." },
        { status: 400 }
      );
    }

    const primaryDigits = String(phone).replace(/\D/g, "");
    if (primaryDigits.length !== 11) {
      return NextResponse.json(
        { error: "Customer primary phone number must be exactly 11 digits (e.g. 03001234567)." },
        { status: 400 }
      );
    }

    if (secPhone !== undefined && secPhone !== null && typeof secPhone !== "string") {
      return NextResponse.json({ error: "Secondary phone number must be text." }, { status: 400 });
    }
    if (typeof secPhone === "string" && secPhone.trim()) {
      const secDigits = String(secPhone).replace(/\D/g, "");
      if (secDigits.length !== 11) {
        return NextResponse.json(
          { error: "Secondary phone number must be exactly 11 digits (e.g. 03211234567)." },
          { status: 400 }
        );
      }
    }

    // Combine primary and secondary phone if secondary provided
    const combinedPhone = typeof secPhone === "string" && secPhone.trim()
      ? `${phone.trim()} / ${secPhone.trim()}`
      : phone.trim();

    if (email !== undefined && email !== null && typeof email !== "string") {
      return NextResponse.json({ error: "Email address must be text." }, { status: 400 });
    }
    const cleanEmail = typeof email === "string" ? email.trim() : "";
    if (cleanEmail && (cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail))) {
      return NextResponse.json({ error: "Enter a valid customer email address." }, { status: 400 });
    }

    const parsedLat = lat === undefined || lat === null || lat === "" ? null : Number(lat);
    const parsedLng = lng === undefined || lng === null || lng === "" ? null : Number(lng);
    if (
      (parsedLat !== null && (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90)) ||
      (parsedLng !== null && (!Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180))
    ) {
      return NextResponse.json({ error: "Customer coordinates are outside the valid latitude/longitude range." }, { status: 400 });
    }
    if ((parsedLat === null) !== (parsedLng === null)) {
      return NextResponse.json({ error: "Provide both latitude and longitude, or neither." }, { status: 400 });
    }

    // Duplicate phone check: compares the last 10 digits (see phoneMatchKey), so
    // "0300-1234567", "03001234567" and a legacy stored "+92 300 1234567" are the same number;
    // the new primary and secondary numbers are both checked against every saved number
    // (a saved phone may hold "primary / secondary").
    const phoneKeysToCheck = [phoneMatchKey(primaryDigits)];
    if (typeof secPhone === "string" && secPhone.trim()) phoneKeysToCheck.push(phoneMatchKey(secPhone));
    let existing: { id: string; name: string; phone: string } | null = null;
    for (const key of phoneKeysToCheck) {
      existing = await findCustomerByPhoneKey(key);
      if (existing) break;
    }

    if (existing && !body.allowDuplicatePhone) {
      return NextResponse.json(
        {
          error: `A customer with this phone number already exists: "${existing.name}" (${existing.phone}). Please link to the existing customer or confirm duplicate registration.`,
          existingCustomer: { id: existing.id, name: existing.name, phone: existing.phone },
        },
        { status: 409 }
      );
    }

    const customer = await prisma.customer.create({
      data: {
        name: name.trim(),
        phone: combinedPhone,
        email: cleanEmail || null,
        addressText: addressText.trim(),
        lat: parsedLat,
        lng: parsedLng,
      },
    });

    await AuditService.recordCrudAction({
      actorName: gate.actor.name || "User",
      actorRole: gate.actor.role || "user",
      actorId: gate.actor.id,
      entityType: "Customer",
      entityId: customer.id,
      entityNumber: customer.name,
      actionType: "CREATE",
      description: `Created Customer record for ${customer.name} (${customer.phone})`,
      stateBefore: null,
      stateAfter: customer,
      canRollback: true,
    });

    return NextResponse.json(customer, { status: 201 });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
