"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useRole } from "@/contexts/RoleContext";
import { ROLE_HOME } from "@/lib/roleHome";

/**
 * Role landing (module 22): approvers land on their approvals home
 * (/dashboards defaults non-admins to "My Approvals"), operational
 * roles on their module. A Project Manager / project supervisor is an
 * assignment, not a role — if the approvals endpoint reports projects
 * assigned to this login, they land on the dashboard's My Projects
 * view whatever their ERP role is.
 */
export default function RootPage() {
  const router = useRouter();
  const { activeRole } = useRole();

  useEffect(() => {
    let cancelled = false;
    const home = ROLE_HOME[activeRole] || "/jobs";
    if (home.startsWith("/dashboards") || activeRole === "technician") {
      router.replace(home);
      return;
    }
    // PM/supervisor-by-assignment check for roles whose home is elsewhere.
    fetch("/api/approvals/counts")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data && Array.isArray(data.myProjects) && data.myProjects.length > 0) {
          router.replace("/dashboards?tab=approvals");
        } else {
          router.replace(home);
        }
      })
      .catch(() => {
        if (!cancelled) router.replace(home);
      });
    return () => {
      cancelled = true;
    };
  }, [activeRole, router]);

  return null;
}
