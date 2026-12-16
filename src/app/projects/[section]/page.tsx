import { notFound } from "next/navigation";
import ProjectsWorkspace from "@/components/projects/ProjectsWorkspace";
import { PROJECT_SECTIONS, projectSectionBySlug } from "@/components/projects/projectSections";

export function generateStaticParams() {
  return PROJECT_SECTIONS.filter((s) => s.tab !== null).map((s) => ({ section: s.slug }));
}

export default async function ProjectSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  const meta = projectSectionBySlug(section);
  if (!meta || meta.tab === null) notFound();
  return <ProjectsWorkspace section={meta.slug} />;
}
