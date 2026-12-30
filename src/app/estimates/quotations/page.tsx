import { redirect } from "next/navigation";

// Quotations folded into the one Estimates list (client #155):
// estimate / quotation / BOQ are one entry, filtered by kind chip.
export default function QuotationsRedirectPage() {
  redirect("/estimates/estimates?kind=QUOTATION");
}
