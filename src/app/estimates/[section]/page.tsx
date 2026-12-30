import { notFound } from "next/navigation";
import EstimatesWorkspace from "@/components/estimates/EstimatesWorkspace";
import { ESTIMATE_SECTIONS, estimateSectionBySlug } from "@/components/estimates/estimateSections";

// Unknown slugs must 404 at routing time; without this the root
// loading stream flushes HTTP 200 before notFound() runs (soft-404).
export const dynamicParams = false;

export function generateStaticParams() {
  return ESTIMATE_SECTIONS.map((s) => ({ section: s.slug }));
}

export default async function EstimateSectionPage({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { section } = await params;
  const meta = estimateSectionBySlug(section);
  if (!meta) notFound();
  return <EstimatesWorkspace section={meta.slug} />;
}
