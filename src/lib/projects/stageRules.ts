/**
 * Client flow document: "the next stage cannot start until that record
 * exists". Petty cash (step 8) and daily progress (step 10) open only once
 * the project is awarded, its budget approved and its team assigned.
 */
const BEFORE_SITE_WORK = ["inquiry", "boq", "drawings", "assigned"];

export function siteWorkStarted(stage: string | null | undefined): boolean {
  return !BEFORE_SITE_WORK.includes(String(stage || "").toLowerCase());
}

export const SITE_WORK_NOT_STARTED =
  "This opens when the site work starts. First the award, the approved budget and the team must be in place.";
