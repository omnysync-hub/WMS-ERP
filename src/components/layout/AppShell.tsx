"use client";

import React, { useState, useEffect } from "react";
import { usePathname } from "next/navigation";
import Sidebar from "./Sidebar";
import DialogHost from "@/components/ui/DialogHost";
import Topbar from "./Topbar";
import AddCustomerDrawer from "@/components/drawers/AddCustomerDrawer";
import { ToastProvider } from "@/contexts/ToastContext";
import RealtimeRequestWatcher from "@/components/RealtimeRequestWatcher";

import { RoleProvider } from "@/contexts/RoleContext";
import { setupGlobalClickTracker, logActivity } from "@/lib/telemetry";
import { realtimeSync, SyncEvent } from "@/lib/realtimeSync";
import { urgentAlertManager } from "@/lib/notificationAudio";
import UrgentAlertBanner from "@/components/ui/UrgentAlertBanner";

import toast from "@/lib/toast";

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileNavigationOpen, setIsMobileNavigationOpen] = useState(false);
  const [isAddCustomerOpen, setIsAddCustomerOpen] = useState(false);

  // Middleware page-gate redirects land here with ?access=denied;
  // say why instead of a silent bounce (Pass4-10/14).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("access") === "denied") {
      toast.warning("That page is restricted for your role. You have been taken to your home page.", {
        title: "Access restricted",
      });
      params.delete("access");
      const qs = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    }
  }, [pathname]);

  // Real-Time Event Listener for Audio/TTS Notifications and Toasts
  useEffect(() => {
    const unsub = realtimeSync.subscribe((event: SyncEvent) => {
      if (event.type === "DISCOUNT_REQUESTED") {
        const spoken = `Attention. Request for discount received on Work Order ${event.jobNumber || ""}. Please review and authorize discount.`;
        urgentAlertManager.addAlert({
          id: `discount-${event.jobId || event.jobNumber || Date.now()}`,
          type: "discount",
          jobId: event.jobId,
          jobNumber: event.jobNumber,
          title: "Request for Discount",
          message: event.message || `Technician requested discount on Work Order #${event.jobNumber || ""}`,
          spokenText: spoken,
        });

        toast.notification(
          "Discount Requested",
          `💰 ${event.message || spoken}`,
          {
            duration: 9000,
            action: {
              label: "Review",
              href: "/accounts",
            },
          }
        );
      } else if (event.type === "INVENTORY_REQUESTED") {
        const spoken = `Attention. Request for inventory received on Work Order ${event.jobNumber || ""}. Please issue warehouse materials.`;
        urgentAlertManager.addAlert({
          id: `inventory-${event.jobId || event.jobNumber || Date.now()}`,
          type: "inventory",
          jobId: event.jobId,
          jobNumber: event.jobNumber,
          title: "Request for Inventory",
          message: event.message || `Technician requested warehouse materials on Work Order #${event.jobNumber || ""}`,
          spokenText: spoken,
        });

        toast.notification(
          "Inventory Requested",
          `📦 ${event.message || spoken}`,
          {
            duration: 9000,
            action: {
              label: "Inventory",
              href: "/inventory",
            },
          }
        );
      } else if (event.type === "INVENTORY_FULFILLED") {
        if (event.jobId) {
          urgentAlertManager.resolveAlertsByJob(event.jobId, "inventory");
        }
      } else if (event.type === "DISCOUNT_GRANTED") {
        if (event.jobId) {
          urgentAlertManager.resolveAlertsByJob(event.jobId, "discount");
        }
      }
    });

    return () => unsub();
  }, []);

  // Global Omni-Click Telemetry Listener
  useEffect(() => {
    const cleanup = setupGlobalClickTracker();
    return () => cleanup();
  }, []);

  // Track Route Navigation
  useEffect(() => {
    if (pathname) {
      setIsMobileNavigationOpen(false);
      logActivity({
        action: "VIEW_PAGE",
        target: `Page visited: ${pathname}`,
        category: "NAVIGATION",
        metadata: { path: pathname },
      });
    }
  }, [pathname]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("sidebar_collapsed");
      if (saved !== null) {
        setIsSidebarCollapsed(saved === "true");
      }
    } catch (e) {
      // ignore
    }
  }, []);

  const handleToggleSidebar = () => {
    const next = !isSidebarCollapsed;
    setIsSidebarCollapsed(next);
    try {
      localStorage.setItem("sidebar_collapsed", String(next));
    } catch (e) {
      // ignore
    }
  };

  if (pathname === "/login" || pathname === "/change-password") {
    return <ToastProvider>{children}</ToastProvider>;
  }

  // If on dedicated mobile route, render mobile layout with RoleProvider & ToastProvider
  if (pathname?.startsWith("/mobile")) {
    return (
      <RoleProvider>
        <ToastProvider>
          <main className="min-h-screen bg-[#0C0D10]">{children}</main>
        </ToastProvider>
      </RoleProvider>
    );
  }

  return (
    <RoleProvider>
      <ToastProvider>
      <DialogHost />
      <a
        href="#main-content"
        className="fixed left-3 top-3 z-[110] -translate-y-20 rounded-lg bg-white px-3 py-2 text-xs font-bold text-[#18181B] shadow-xl transition-transform focus:translate-y-0"
      >
        Skip to main content
      </a>
      <div className="min-h-screen bg-[#18181B] p-0 sm:p-2.5 flex overflow-hidden">
        {/* Outer rounded dark frame sitting inside page edge */}
        <div className="flex-1 flex h-screen sm:h-[calc(100vh-1.25rem)] sm:rounded-2xl overflow-hidden bg-[#18181B] border-0 sm:border border-[#27272A]/40 relative">
          {/* Continuous Dark Left Sidebar */}
          <div className="hidden lg:block h-full">
            <Sidebar
              isCollapsed={isSidebarCollapsed}
              onToggleCollapse={handleToggleSidebar}
            />
          </div>

          {isMobileNavigationOpen && (
            <div className="fixed inset-0 z-50 flex lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation menu">
              <button
                type="button"
                className="absolute inset-0 bg-black/60 backdrop-blur-[2px]"
                onClick={() => setIsMobileNavigationOpen(false)}
                aria-label="Close navigation menu"
              />
              <div className="relative h-full shadow-2xl animate-in slide-in-from-left duration-200">
                <Sidebar
                  isCollapsed={false}
                  onToggleCollapse={() => setIsMobileNavigationOpen(false)}
                    />
              </div>
            </div>
          )}

          {/* Right Column: Continuous Dark Topbar + Inset Rounded Content Area */}
          <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
            {/* Continuous Dark Topbar (exact same background color, no visible seam) */}
            <Topbar
              onOpenNavigation={() => setIsMobileNavigationOpen(true)}
              onOpenCustomerDrawer={() => setIsAddCustomerOpen(true)}
            />

            {/* Inset White/Light Content Area (Floating rounded-rectangle-within-a-frame) */}
            <main
              id="main-content"
              tabIndex={-1}
              className="flex-1 bg-[#F7F7F8] lg:rounded-tl-2xl overflow-y-auto p-3 sm:p-3 shadow-[inset_0_2px_4px_rgba(0,0,0,0.06)] focus:outline-none flex flex-col"
            >
              <div className="w-full max-w-[1920px] mx-auto flex-1">
                {children}
              </div>
              <footer className="w-full max-w-[1920px] mx-auto pt-6 pb-2 mt-auto flex items-center justify-between text-xs text-[#71717A] border-t border-[#E4E4E7]/60">
                <span className="text-[11px] text-[#A1A1AA]">
                  © {new Date().getFullYear()} Workman Services. All rights reserved.
                </span>
                <span className="text-[11px] font-medium text-[#71717A]">
                  Powered by{" "}
                  <a
                    href="https://omnysync.com"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-[#0D7A5F] hover:underline transition-colors"
                  >
                    OmnySync
                  </a>
                </span>
              </footer>
            </main>
          </div>
        </div>

        {/* Global Quick Add Customer Drawer */}
        <AddCustomerDrawer
          isOpen={isAddCustomerOpen}
          onClose={() => setIsAddCustomerOpen(false)}
          onCustomerCreated={(c) => {
            toast.success(`Customer "${c.name}" added successfully.`, { title: "Customer Created" });
          }}
        />
        <UrgentAlertBanner />
        {/* Server-polling watcher: loud sound + spoken alerts for NEW discount
            and stock requests (the realtimeSync bus only hears this browser). */}
        <RealtimeRequestWatcher />
      </div>
      </ToastProvider>
    </RoleProvider>
  );
}
