import { notFound } from "next/navigation";
import ProjectsWorkspace from "@/components/projects/ProjectsWorkspace";
import { PROJECT_SECTIONS, projectSectionBySlug } from "@/components/projects/projectSections";

// Unknown slugs must 404 at routing time; without this the root
// loading stream flushes HTTP 200 before notFound() runs (soft-404).
export const dynamicParams = false;

export function generateStaticParams() {
  return PROJECT_SECTIONS.map((s) => ({ section: s.slug }));
}

export default async function ProjectSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  const meta = projectSectionBySlug(section);
  if (!meta) notFound();
  return <ProjectsWorkspace section={meta.slug} />;
}
