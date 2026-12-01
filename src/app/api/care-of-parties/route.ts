import { NextRequest, NextResponse } from "next/server";
import { requireJobsPermission, requireOfficePermission } from "@/lib/auth/erpActor";
import { prisma } from "@/lib/prisma";
import { careOfBalances, createCareOfParty } from "@/lib/careOfLedger";

export async function GET(request: NextRequest) {
  const gate = await requireOfficePermission(request, "jobs.view_directory");
  if (gate.error) return gate.error;
  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search")?.trim().toLowerCase();

    const parties = await prisma.careOfParty.findMany({
      include: {
        _count: {
          select: { jobs: true },
        },
      },
      orderBy: {
        companyName: "asc",
      },
    });

    const balances = await careOfBalances(prisma);
    const filtered = search
      ? parties.filter(
          (p) =>
            p.companyName.toLowerCase().includes(search) ||
            p.personName?.toLowerCase().includes(search) ||
            p.phone?.toLowerCase().includes(search)
        )
      : parties;

    return NextResponse.json({
      careOfParties: filtered.map((p) => ({
        id: p.id,
        companyName: p.companyName,
        personName: p.personName,
        phone: p.phone,
        jobsCount: p._count.jobs,
        receivableBalance: balances.get(p.id) || 0, // owed to us, inside 1100 AR
        createdAt: p.createdAt,
      })),
    });
  } catch (error: any) {
    console.error("Failed fetching care-of parties:", error);
    return NextResponse.json(
      { error: "Failed to retrieve care-of parties", details: error.message },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  // Creating a partner is part of creating a job (Fast Job Intake's
  // "Add Care Off Partner"), so job creators may add one; full management
  // (edit/delete on the Care-Of directory, the [id] route) stays jobs.manage.
  // Accounts staff who post care-of entries (accounts.post_entries) also
  // register parties from the Accounts screens — they were previously
  // blocked unless they also held job-intake rights.
  const gate = await requireJobsPermission(request, ["jobs.create_job", "jobs.manage", "accounts.post_entries"]);
  if (gate.error) return gate.error;
  try {
    const body = await request.json();
    const { companyName, personName, phone } = body;

    if (!companyName || !companyName.trim()) {
      return NextResponse.json(
        { error: "Company name is required." },
        { status: 400 }
      );
    }

    // Check if duplicate company name exists
    const existing = await prisma.careOfParty.findFirst({
      where: {
        companyName: {
          equals: companyName.trim(),
          mode: "insensitive",
        },
      },
    });

    if (existing) {
      // Update contact person and phone if missing
      const updated = await prisma.careOfParty.update({
        where: { id: existing.id },
        data: {
          personName: personName?.trim() || existing.personName,
          phone: phone?.trim() !== undefined ? phone.trim() : existing.phone,
        },
      });
      return NextResponse.json({ careOfParty: updated, isExisting: true });
    }

    const careOfParty = await createCareOfParty(prisma, {
      companyName: companyName.trim(),
      personName: personName?.trim() || "",
      phone: phone?.trim() || null,
    });

    return NextResponse.json({ careOfParty, isExisting: false }, { status: 201 });
  } catch (error: any) {
    console.error("Failed creating care-of party:", error);
    return NextResponse.json(
      { error: "Failed to create care-of party", details: error.message },
      { status: 500 }
    );
  }
}
