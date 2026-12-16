import { notFound } from "next/navigation";
import PosHubWorkspace from "@/components/pos/PosHubWorkspace";
import { POS_SECTIONS, posSectionBySlug } from "@/components/pos/posSections";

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
