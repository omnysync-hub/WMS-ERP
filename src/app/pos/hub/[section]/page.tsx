import { notFound } from "next/navigation";
import PosHubWorkspace from "@/components/pos/PosHubWorkspace";
import { POS_SECTIONS, posSectionBySlug } from "@/components/pos/posSections";

// Unknown slugs must 404 at routing time; without this the root
// loading stream flushes HTTP 200 before notFound() runs (soft-404).
export const dynamicParams = false;

export function generateStaticParams() {
  return POS_SECTIONS.map((s) => ({ section: s.slug }));
}

export default async function PosHubSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  const meta = posSectionBySlug(section);
  if (!meta) notFound();
  return <PosHubWorkspace section={meta.slug} />;
}
