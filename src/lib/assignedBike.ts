import { prisma } from "@/lib/prisma";

/**
 * Assigned-bike resolution for the technician app (Field Companion).
 *
 * HR assigns company assets to employees in HRM → Assets (AssetAssignment
 * rows; the open row — returnedAt NULL — is the current holder, mirrored
 * by Asset.currentEmployeeId + status "Assigned"). A "bike" for the
 * meter-reading flow is a VEHICLE asset: the register's only vehicle
 * category is "Company Vehicles"; an asset whose category or name says
 * bike / motorcycle also counts, so a fleet recorded under a slightly
 * different label still resolves.
 *
 * The registration the app pre-fills comes from, in order:
 *   1. Asset.registrationNo — the field HR fills in for bikes/vehicles;
 *   2. a plate-looking token written in the asset's name (assets
 *      registered before the field existed, e.g. "Honda CD70 LEA-1234");
 *   3. null — the assignment is still reported (the app shows "Your
 *      bike: <name>") but nothing is pre-filled; no fake data.
 *
 * Rule for several assigned assets: among the technician's current
 * vehicle assets, the most recently assigned one WITH a resolvable
 * registration wins; if none has a registration, the most recently
 * assigned vehicle is reported with registration null.
 */

export interface AssignedBike {
  /** Plate to pre-fill in the meter flow, or null when none is recorded. */
  registration: string | null;
  /** Asset label as HR recorded it (Asset.name). */
  name: string;
  /** Asset tag (AST-2026-001). */
  tag: string;
  category: string;
}

interface AssetLike {
  id: string;
  tag: string;
  name: string;
  category: string;
  registrationNo?: string | null;
}

/** A vehicle asset (bike / company vehicle) in the Assets register. */
export function isVehicleAsset(asset: AssetLike): boolean {
  if (/vehicle/i.test(asset.category)) return true;
  return /\b(bike|motorcycle|motor cycle|scooter)\b/i.test(
    `${asset.category} ${asset.name}`
  );
}

/**
 * Conservative Pakistani plate extraction from free text. Returns the
 * plate upper-cased with a single hyphen separator ("LEA 1234" →
 * "LEA-1234"), or null when the text carries no plate-looking token.
 */
export function extractRegistration(text: string | null | undefined): string | null {
  if (!text) return null;
  const upper = text.toUpperCase();
  // LEA-1234 / LEA 1234 / LEA1234 — 3 letters + 3-4 digits.
  const threeLetter = /\b([A-Z]{3})[-\s]?(\d{3,4})\b/.exec(upper);
  if (threeLetter) return `${threeLetter[1]}-${threeLetter[2]}`;
  // LE 12 3456 — 2 letters + 2 digits + 4 digits (older series).
  const splitSeries = /\b([A-Z]{2})[-\s](\d{2})[-\s](\d{4})\b/.exec(upper);
  if (splitSeries) return `${splitSeries[1]}-${splitSeries[2]}-${splitSeries[3]}`;
  // ABC-123 / AB-1234 — generic letters + hyphen + digits.
  const generic = /\b([A-Z]{2,4})-(\d{2,4})\b/.exec(upper);
  if (generic) return `${generic[1]}-${generic[2]}`;
  return null;
}

/** Registration recorded on the asset, or a plate written in its name. */
export function registrationOf(asset: AssetLike): string | null {
  const recorded = asset.registrationNo?.trim().toUpperCase();
  if (recorded) return recorded;
  return extractRegistration(asset.name);
}

function toAssignedBike(asset: AssetLike): AssignedBike {
  return {
    registration: registrationOf(asset),
    name: asset.name,
    tag: asset.tag,
    category: asset.category,
  };
}

/** The bike currently assigned to an employee, or null when none is. */
export async function resolveAssignedBike(
  employeeId: string
): Promise<AssignedBike | null> {
  if (!employeeId) return null;

  const [openAssignments, currentAssets] = await Promise.all([
    prisma.assetAssignment.findMany({
      where: { employeeId, returnedAt: null },
      include: { asset: true },
      orderBy: { assignedAt: "desc" },
    }),
    prisma.asset.findMany({
      where: { currentEmployeeId: employeeId, status: "Assigned" },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  // Most recent first: open assignment rows carry the assignment time;
  // assets known only via currentEmployeeId follow in creation order.
  const seen = new Set<string>();
  const ordered: AssetLike[] = [];
  for (const row of openAssignments) {
    if (row.asset && !seen.has(row.asset.id)) {
      seen.add(row.asset.id);
      ordered.push(row.asset);
    }
  }
  for (const asset of currentAssets) {
    if (!seen.has(asset.id)) {
      seen.add(asset.id);
      ordered.push(asset);
    }
  }

  const vehicles = ordered.filter(isVehicleAsset);
  if (vehicles.length === 0) return null;

  const withRegistration = vehicles.find((a) => registrationOf(a) != null);
  return toAssignedBike(withRegistration ?? vehicles[0]);
}
