"use client";

// Projects Overview & Directory. Every other Projects section is its own
// page under /projects/[section], reached from the expandable sidebar.
import ProjectsWorkspace from "@/components/projects/ProjectsWorkspace";

export default function ProjectsPage() {
  return <ProjectsWorkspace section="overview" />;
}
