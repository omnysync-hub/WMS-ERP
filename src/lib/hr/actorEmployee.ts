import { prisma } from "@/lib/prisma";

/**
 * Employee record linked to an ERP login (Pass4-12): reportingManagerId
 * and employee ids are EMPLOYEE ids, while actor.id is the ERP USER id.
 * Comparing them directly broke reporting-manager leave approval and
 * would break any self-action (SoD) check. Resolve once, compare ids
 * in the same space.
 */
export async function actorEmployeeId(actorId: string | null | undefined): Promise<string | null> {
  if (!actorId || actorId === "anonymous") return null;
  const emp = await prisma.employee.findFirst({
    where: { OR: [{ id: actorId }, { erpUserId: actorId }] },
    select: { id: true },
  });
  return emp?.id ?? null;
}

/** True when the target employee IS the actor's own employee record. */
export async function isActorEmployee(
  actorId: string | null | undefined,
  employeeId: string | null | undefined
): Promise<boolean> {
  if (!employeeId) return false;
  if (actorId && actorId === employeeId) return true;
  const linked = await actorEmployeeId(actorId);
  return Boolean(linked && linked === employeeId);
}
