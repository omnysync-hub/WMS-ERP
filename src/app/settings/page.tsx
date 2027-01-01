"use client";

import React, { useState } from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import {
  Briefcase,
  ChevronRight,
  CreditCard,
  History,
  Landmark,
  Layers,
  Lock,
  Percent,
  Phone,
  Ruler,
  ShieldCheck,
  Users,
  Utensils,
  Wallet,
} from "lucide-react";
import { useRole } from "@/contexts/RoleContext";
import { cn } from "@/lib/utils";
import { Empty, IconChip, look, SearchBox } from "@/components/ui/Look";

export default function SettingsHubPage() {
  const { activeUser, currentPersona, hasPermission } = useRole();
  const [search, setSearch] = useState("");
  const any = (...keys: string[]) => keys.some((k) => hasPermission(k as any));

  // `also` holds other words people look for, so the search finds them.
  const groups = [
    {
      title: "Jobs & stock",
      items: [
        { title: "Job types", note: "Choices in the new job form", also: "job nature service installation repair", href: "/settings/job-types", icon: Briefcase, enabled: any("jobs.manage", "settings.accounting") },
        { title: "Product, brand & model", note: "Lists used on every job", also: "equipment appliance dropdown catalog", href: "/settings/product-dropdowns", icon: Layers, enabled: any("jobs.manage", "inventory.restock") },
        { title: "Stock units", note: "Pieces, feet, kg", also: "uom measurement", href: "/settings/stock-units", icon: Ruler, enabled: any("inventory.stock_units") },
        { title: "Storekeeper contact", note: "Call button in the app", also: "phone number", href: "/settings/storekeeper-contact", icon: Phone, enabled: any("settings.accounting", "jobs.manage") },
      ],
    },
    {
      title: "Money",
      items: [
        { title: "Accounting", note: "Chart of accounts and mappings", also: "ledger journal", href: "/settings/accounting", icon: CreditCard, enabled: any("settings.accounting") },
        { title: "Taxes", note: "Rates for invoices and bills", also: "gst pst pra wht fbr sales tax", href: "/settings/taxes", icon: Percent, enabled: any("settings.taxes", "settings.accounting") },
        { title: "Posting & payments", note: "Where cash handovers go", also: "deposit misplaced items recovery account", href: "/settings/posting", icon: Landmark, enabled: any("settings.accounting", "jobs.manage") },
        { title: "Setup & go-live", note: "Opening balances, sign off", also: "company wizard", href: "/setup", icon: ShieldCheck, enabled: any("settings.accounting") },
      ],
    },
    {
      title: "People",
      items: [
        { title: "Users & roles", note: "Who can open what", also: "accounts permissions password", href: "/settings/users-roles", icon: Users, enabled: any("settings.manage_users", "settings.manage_roles") },
        { title: "Payroll", note: "Absence, tax, EOBI, limits", also: "salary slabs advance fine", href: "/settings/payroll", icon: Wallet, enabled: any("settings.accounting", "hrm.payroll") },
        { title: "Food, petrol & commission", note: "Added for technicians by itself", also: "auto expenses bike km rate", href: "/settings/auto-expenses", icon: Utensils, enabled: any("settings.accounting", "jobs.manage") },
        { title: "Audit log", note: "Every change, and undo", also: "history rollback revert", href: "/audit", icon: History, enabled: any("audit.view_logs") },
      ],
    },
  ];

  const q = search.trim().toLowerCase();
  const shown = groups
    .map((g) => ({ ...g, items: g.items.filter((i) => !q || `${i.title} ${i.note} ${i.also}`.toLowerCase().includes(q)) }))
    .filter((g) => g.items.length > 0);

  return (
    <div className="space-y-5">
      <PageHeader
        clean
        title="Settings"
        subtitle={`Signed in as ${[activeUser.name, currentPersona.designation].filter(Boolean).join(", ")}`}
        actions={any("settings.manage_users", "settings.manage_roles") && (
          <Link href="/settings/users-roles" className={look.primary}><Users className="h-4 w-4" /> Users & Roles</Link>
        )}
      />

      <SearchBox value={search} onChange={setSearch} placeholder="Find a setting" className="w-full sm:w-80" />

      {shown.length === 0 && <div className={look.panel}><Empty title="No setting with that name">Try another word, such as tax or salary.</Empty></div>}

      <div className="grid items-start gap-4 lg:grid-cols-3">
        {shown.map((group) => (
          <section key={group.title} className={cn(look.panel, "p-5 pb-2")}>
            <h2 className={look.title}>{group.title}</h2>
            <ul className="mt-2 divide-y divide-[#F0F1F4]">
              {group.items.map((item) => {
                const Icon = item.icon;
                const inner = (
                  <>
                    <IconChip tone={item.enabled ? "green" : "grey"}><Icon /></IconChip>
                    <span className="min-w-0 flex-1">
                      <span className={cn("block text-sm font-medium", item.enabled ? "text-[#18181B]" : "text-[#63636B]")}>{item.title}</span>
                      <span className={cn(look.sub, "block")}>{item.enabled ? item.note : "Your role cannot open this"}</span>
                    </span>
                    {item.enabled ? <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-[#71717A]" /> : <Lock aria-hidden className="h-4 w-4 shrink-0 text-[#71717A]" />}
                  </>
                );
                const cls = "-mx-2 flex min-h-16 items-center gap-3 rounded-[10px] px-2 py-2.5";
                return (
                  <li key={item.href}>
                    {item.enabled
                      ? <Link href={item.href} className={cn(cls, "transition hover:bg-[#F6F7F8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F]")}>{inner}</Link>
                      : <div aria-disabled="true" className={cls}>{inner}</div>}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
