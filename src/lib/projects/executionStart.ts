/**
 * Order-independent execution start (slice05 P0-3, 2026-12-24).
 * Execution begins when ALL of: stage assigned/drawings, budget approved,
 * awarded (PO/WO), PM, one supervisor, and at least one real team member
 * beyond PM/supervisor/AM/engineer. Called after every action that can
 * complete the set (budget approval, award, role assignment, team edit),
 * so the order those happen in no longer matters.
 */
export interface ExecutionReadiness {
  ready: boolean;
  missing: string[]; // award | pm | supervisor | team | budget
  teamCount: number;
}

export async function executionReadiness(client: any, project: any): Promise<ExecutionReadiness> {
  const leaders = new Set(
    [project?.managerId, project?.supervisorId, project?.assistantManagerId, project?.engineerId].filter(Boolean)
  );
  const members = await client.projectTeamMember.findMany({
    where: { projectId: project.id },
    select: { employeeId: true, projectRole: true },
  });
  const teamCount = members.filter(
    (m: any) =>
      !leaders.has(m.employeeId) &&
      !["pm", "supervisor", "assistant_manager", "engineer"].includes(String(m.projectRole || "member"))
  ).length;
  const awarded = Boolean(project?.clientPoNumber || project?.workOrderRef);
  const missing: string[] = [];
  if (project?.budgetStatus !== "approved") missing.push("budget");
  if (!awarded) missing.push("award");
  if (!project?.managerId) missing.push("pm");
  if (!project?.supervisorId) missing.push("supervisor");
  if (teamCount === 0) missing.push("team");
  return { ready: missing.length === 0, missing, teamCount };
}

/** Flip assigned/drawings -> in_execution when ready. Returns updated project or null. */
export async function maybeStartExecution(
  client: any,
  projectId: string,
  actorName: string,
  action: string
): Promise<any | null> {
  const project = await client.project.findUnique({ where: { id: projectId } });
  if (!project || !["assigned", "drawings"].includes(String(project.stage))) return null;
  const { ready } = await executionReadiness(client, project);
  if (!ready) return null;
  const updated = await client.project.update({ where: { id: projectId }, data: { stage: "in_execution" } });
  try {
    await client.projectStageEvent.create({
      data: {
        projectId,
        stage: "in_execution",
        action,
        actor: actorName,
        notes: "Execution started — budget approved, awarded, PM + supervisor + team in place",
      },
    });
  } catch { /* timeline must never break the transition */ }
  return updated;
}
