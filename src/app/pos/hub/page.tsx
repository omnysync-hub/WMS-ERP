import { redirect } from "next/navigation";
import { posSlugForTab } from "@/components/pos/posSections";

// AC Hub sections moved to the expandable POS sidebar (2026-12-16), one
// route per section. Bare /pos/hub lands on Overview; legacy ?tab= links
// redirect to the matching section page.
export default async function PosHubIndexPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tab } = await searchParams;
  redirect(`/pos/hub/${tab ? posSlugForTab(tab) : "overview"}`);
}
