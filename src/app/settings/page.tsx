"use client";

import React from "react";
import Link from "next/link";
import PageHeader from "@/components/layout/PageHeader";
import { 
  Users, 
  ShieldCheck, 
  Settings2, 
  Layers, 
  CreditCard, 
  ChevronRight, 
  SlidersHorizontal,
  Lock,
  FileCheck,
  Building,
  Cpu,
  Briefcase,
  Wallet,
  Landmark,
} from "lucide-react";
import { useRole } from "@/contexts/RoleContext";

export default function SettingsHubPage() {
  const { activeUser, currentPersona, hasPermission } = useRole();

  const settingsCards = [
    {
      title: "Job Nature / Type Dropdown",
      subtitle: "Add, Edit & Remove Service Types",
      description:
        "Customize options for Job Nature / Type dropdowns (Installation & Commissioning, Emergency Repair, AC Gas Recharge, etc.) used across job creation and booking forms.",
      href: "/settings/job-types",
      icon: Briefcase,
      badge: "Service Intake",
      badgeColor: "bg-amber-50 text-amber-800 border-amber-200",
      enabled: hasPermission("jobs.manage") || hasPermission("settings.accounting"),
      statText: "Configurable Job Natures",
    },
    {
      title: "Auto Expenses (Food & Petrol)",
      subtitle: "Attendance Food Rate & Per-Km Petrol Rate",
      description:
        "Set the daily food amount added automatically for every employee marked present, and the per-kilometre petrol rate applied to bike meter readings (ending − starting). Both land as pending claims in the expense clearance queue.",
      href: "/settings/auto-expenses",
      icon: Wallet,
      badge: "Technician Expenses",
      badgeColor: "bg-emerald-50 text-emerald-800 border-emerald-200",
      enabled: hasPermission("settings.accounting") || hasPermission("jobs.manage"),
      statText: "Auto Food & Petrol",
    },
    {
      title: "User Accounts & Role Permissions",
      subtitle: "Granular Sub-Part Access Matrix",
      description:
        "Create and manage user accounts, toggle user access on/off completely, create custom roles, and fine-tune sub-part permissions for jobs, dispatch, inventory, accounts, and HRM.",
      href: "/settings/users-roles",
      icon: Users,
      badge: "Core Security",
      badgeColor: "bg-emerald-50 text-emerald-800 border-emerald-200",
      enabled: hasPermission("settings.manage_users") || hasPermission("settings.manage_roles"),
      statText: "Full ERP Action Toggles",
    },
    {
      title: "Accounting & Chart of Accounts",
      subtitle: "Financial Defaults & Ledgers",
      description:
        "Manage the chart of accounts and the automated journal posting mappings (which ledger each transaction type debits and credits).",
      href: "/settings/accounting",
      icon: CreditCard,
      badge: "Finance & Audit",
      badgeColor: "bg-blue-50 text-blue-800 border-blue-200",
      enabled: hasPermission("settings.accounting"),
      statText: "GAAP Ledger Engine",
    },
    {
      title: "Posting & Payments",
      subtitle: "Deposit Into, Misplaced Items & Recovery Account",
      description:
        "Choose where technician cash handovers are posted (always Cash in Hand, or the account picked in Deposit Into), whether misplaced items can be reported on finalized jobs, and which account misplaced-item recoveries are credited to.",
      href: "/settings/posting",
      icon: Landmark,
      badge: "Finance & Audit",
      badgeColor: "bg-blue-50 text-blue-800 border-blue-200",
      enabled: hasPermission("settings.accounting") || hasPermission("jobs.manage"),
      statText: "Posting Behaviour",
    },
    {
      title: "Payroll Settings",
      subtitle: "Absent Deduction, Tax Slabs, EOBI & Caps",
      description:
        "Payroll policy setters: absent-day salary deduction (basis, paid/unpaid leave, weekly-off day), income-tax mode with editable FBR slab table, EOBI mode (manual / fixed / % of salary), and advance/fine deduction caps. Defaults keep today's behaviour; the create-payroll screen can override per run.",
      href: "/settings/payroll",
      icon: Wallet,
      badge: "HRM & Payroll",
      badgeColor: "bg-emerald-50 text-emerald-800 border-emerald-200",
      enabled: hasPermission("settings.accounting") || hasPermission("hrm.payroll"),
      statText: "Payroll Policy",
    },
    {
      title: "Taxes (GST, PST/PRA, WHT)",
      subtitle: "Tax Rates & Tax Rules",
      description:
        "Set tax rates with effective dates, choose what is taxed (job invoices, POS, supplier bills, projects), tax-inclusive pricing, discounts, rounding, FOC/care-of rules, customer exemptions and WHT. Includes the tax report.",
      href: "/settings/taxes",
      icon: FileCheck,
      badge: "Finance & Tax",
      badgeColor: "bg-rose-50 text-rose-800 border-rose-200",
      enabled: hasPermission("settings.taxes") || hasPermission("settings.accounting"),
      statText: "FBR / PRA Ready",
    },
    {
      title: "Stock Units & Measurement (UoM)",
      subtitle: "Measurement Units for Stock",
      description:
        "Manage the measurement units (Pcs, Rft, Meters, Liters, Kg, Rolls, Boxes) offered on inventory and procurement forms, and set each unit active or inactive.",
      href: "/settings/stock-units",
      icon: Layers,
      badge: "Supply Chain",
      badgeColor: "bg-purple-50 text-purple-800 border-purple-200",
      enabled: hasPermission("inventory.stock_units"),
      statText: "Inventory Scaling",
    },
    {
      title: "Product, Brand & Model Dropdowns",
      subtitle: "Searchable Textboxes & Catalog Presets",
      description:
        "Customize options for equipment appliance types, manufacturer brands, and model/specification presets used across searchable combobox textboxes in job booking.",
      href: "/settings/product-dropdowns",
      icon: Cpu,
      badge: "Equipment & Catalogs",
      badgeColor: "bg-teal-50 text-teal-800 border-teal-200",
      enabled: hasPermission("jobs.manage") || hasPermission("inventory.restock"),
      statText: "Searchable Textbox Engine",
    },
    {
      title: "Storekeeper Contact",
      subtitle: "Number Technicians Call From the App",
      description:
        "Set the phone number technicians tap in the mobile app to call the storekeeper.",
      href: "/settings/storekeeper-contact",
      icon: Wallet,
      badge: "Field Operations",
      badgeColor: "bg-teal-50 text-teal-800 border-teal-200",
      enabled: hasPermission("settings.accounting") || hasPermission("jobs.manage"),
      statText: "Storekeeper Phone",
    },
    {
      title: "Accounting Setup & Go-Live",
      subtitle: "Company, COA, Mappings & Opening Balances",
      description:
        "The onboarding wizard: company profile, chart of accounts, account mappings, policies, treasury, party and GL opening balances, then go-live sign-off.",
      href: "/setup",
      icon: Building,
      badge: "Finance & Audit",
      badgeColor: "bg-blue-50 text-blue-800 border-blue-200",
      enabled: hasPermission("settings.accounting"),
      statText: "Setup Wizard",
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        moduleName="Software & System Settings"
        currentView="Administration Hub"
      />

      {/* Active Session Identity Card */}
      <div className="bg-white border border-[#E4E4E7] rounded-xl p-5 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-[#0D7A5F]/10 border border-[#0D7A5F]/20 flex items-center justify-center text-[#0D7A5F] font-bold text-base">
            <Settings2 className="w-6 h-6" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-[#18181B] flex items-center gap-2">
              System Configuration & Security Hub
              <span className="text-[10px] font-mono font-normal text-[#71717A] bg-[#F4F4F5] border border-[#E4E4E7] px-2 py-0.5 rounded-full">
                v2.6 Enterprise
              </span>
            </h2>
            <p className="text-xs text-[#71717A] mt-0.5">
              Active Session: <strong>{activeUser.name}</strong> ({currentPersona.designation}) • Role:{" "}
              <span className="font-mono font-semibold text-emerald-800">{activeUser.role}</span> • Account Status:{" "}
              <span className="font-bold text-emerald-600">Active</span>
            </p>
          </div>
        </div>

        {(hasPermission("settings.manage_users") || hasPermission("settings.manage_roles")) && (
          <Link
            href="/settings/users-roles"
            className="inline-flex items-center gap-2 px-3.5 py-2 bg-[#0D7A5F] hover:bg-[#0A624C] text-white rounded-lg text-xs font-semibold shadow-xs transition"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>Manage Users & Roles</span>
          </Link>
        )}
      </div>

      {/* Configuration Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {settingsCards.map((card) => {
          const Icon = card.icon;
          const cardClass = `bg-white rounded-xl border border-[#E4E4E7] p-5 shadow-xs transition flex flex-col justify-between group ${card.enabled ? "hover:shadow-md hover:border-[#0D7A5F]/50" : "opacity-60 cursor-not-allowed"}`;
          const inner = (<>
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="w-10 h-10 rounded-lg bg-[#F4F4F5] group-hover:bg-[#0D7A5F]/10 group-hover:text-[#0D7A5F] text-[#52525B] flex items-center justify-center transition border border-[#EDEDED]">
                    <Icon className="w-5 h-5" />
                  </div>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${card.badgeColor}`}
                  >
                    {card.badge}
                  </span>
                </div>

                <div>
                  <h3 className="text-sm font-bold text-[#18181B] group-hover:text-[#0D7A5F] transition flex items-center gap-1.5">
                    {card.title}
                  </h3>
                  <p className="text-[11px] font-semibold text-emerald-700 mt-0.5">
                    {card.subtitle}
                  </p>
                  <p className="text-xs text-[#71717A] mt-2 leading-relaxed">
                    {card.description}
                  </p>
                </div>
              </div>

              <div className="pt-4 mt-4 border-t border-[#F4F4F5] flex items-center justify-between text-xs">
                <span className="font-mono text-[11px] text-[#71717A] font-medium">
                  {card.statText}
                </span>
                {card.enabled ? (
                  <span className="font-bold text-[#0D7A5F] flex items-center gap-1 group-hover:translate-x-1 transition">
                    Configure
                    <ChevronRight className="w-3.5 h-3.5" />
                  </span>
                ) : (
                  <span className="font-bold text-[#71717A] flex items-center gap-1" title="Your role does not have permission for this setting">
                    <Lock className="w-3.5 h-3.5" /> No permission
                  </span>
                )}
              </div>
            </>);
          return card.enabled ? (
            <Link key={card.href} href={card.href} className={cardClass}>{inner}</Link>
          ) : (
            <div key={card.href} className={cardClass} aria-disabled="true" title="Your role does not have permission for this setting">{inner}</div>
          );
        })}
      </div>

      {/* Enterprise Security Architecture Notice */}
      <div className="bg-[#FAFAFA] border border-[#E4E4E7] rounded-xl p-5 text-xs text-[#52525B] space-y-2">
        <div className="flex items-center gap-2 font-bold text-[#18181B]">
          <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
          <span>Role-Based Access Control (RBAC) & Principle of Least Privilege</span>
        </div>
        <p className="leading-relaxed">
          The system implements granular sub-part permission gates. Administrators can toggle specific actions (such as viewing financials, reassigning technicians, adding services, or issuing warehouse inventory) independently for any system role or specific user account. Suspended user accounts are immediately denied all access across all endpoints and web views.
        </p>
      </div>
    </div>
  );
}
