import { prisma } from "@/lib/prisma";

export interface AvailableAsset {
  id: string;
  tag: string;
  name: string;
  category: string;
}

/**
 * Register assets a site can ask for now: not under repair, not assigned to
 * an employee and not on custody with a project. No holder or cost details,
 * so it is safe for supervisors.
 */
export async function listAvailableAssets(search?: string): Promise<AvailableAsset[]> {
  const held = await (prisma as any).projectAssetCustody.findMany({
    where: { assetId: { not: null }, status: { in: ["issued", "acknowledged", "return_requested"] } },
    select: { assetId: true },
  });
  const q = (search || "").trim();
  return prisma.asset.findMany({
    where: {
      id: { notIn: held.map((h: { assetId: string }) => h.assetId) },
      status: { notIn: ["Under Repair", "Assigned"] },
      assignments: { none: { returnedAt: null } },
      ...(q
        ? { OR: ["tag", "name", "category"].map((f) => ({ [f]: { contains: q, mode: "insensitive" } })) as any }
        : {}),
    },
    select: { id: true, tag: true, name: true, category: true },
    orderBy: { name: "asc" },
    take: 500,
  });
}
