/**
 * The store issues material and hands tools over on projects it is not a
 * team member of, so own-only visibility used to hide every project from it.
 * It may read the projects it can act on, always without money.
 */
export function isStoreViewer(has: (key: string) => boolean): boolean {
  return (
    (has("projects.material_issue") || has("projects.asset_custody")) &&
    !has("projects.manage") &&
    !has("projects.boq_approve") &&
    !has("projects.view_all")
  );
}

/** Running projects, plus any where a tool is still out. */
export const STORE_PROJECT_WHERE = {
  OR: [
    { stage: { in: ["assigned", "in_execution"] } },
    { assetCustody: { some: { returnedAt: null } } },
  ],
};
