"use client";

// Estimates & Billing Overview. Every other section is its own page
// under /estimates/[section], reached from the expandable sidebar.
import EstimatesWorkspace from "@/components/estimates/EstimatesWorkspace";

export default function EstimatesPage() {
  return <EstimatesWorkspace section="overview" />;
}
