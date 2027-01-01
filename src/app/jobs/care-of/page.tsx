"use client";

import React, { useEffect, useState, useMemo } from "react";
import Link from "next/link";
import {
  Building,
  User,
  Phone,
  Plus,
  Search,
  Briefcase,
  Edit2,
  Trash2,
  AlertCircle,
  CheckCircle2,
  X,
  ExternalLink,
  Layers,
  ArrowRight,
  ShieldCheck,
  Sparkles,
  DollarSign,
  TrendingUp,
  Receipt,
  RotateCcw,
} from "lucide-react";
import { useRole } from "@/contexts/RoleContext";
import PageHeader from "@/components/layout/PageHeader";
import SideDrawer from "@/components/ui/SideDrawer";
import RowMenu from "@/components/ui/RowMenu";
import { Count, Empty, IconChip, Initials, Kpi, look, Meter, Ring, SearchBox, Status, tab, tabRow, Two } from "@/components/ui/Look";
import { formatDateTime, formatCurrency, cn } from "@/lib/utils";

interface CareOfPartyItem {
  id: string;
  companyName: string;
  personName: string;
  phone?: string | null;
  jobsCount: number;
  createdAt: string;
}

export default function CareOfSettingsPage() {
  const { activeRole, hasPermission } = useRole();
  // Mirror the API gates: create-party = jobs.create_job | jobs.manage |
  // accounts.post_entries; edit/delete = jobs.manage; subcontracted job
  // intake = jobs.create_job. View-only users see none of these.
  const canManageParties = hasPermission("jobs.manage");
  const canCreateParty = canManageParties || hasPermission("jobs.create_job") || hasPermission("accounts.post_entries");
  const canCreateJob = hasPermission("jobs.create_job");
  const [parties, setParties] = useState<CareOfPartyItem[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTab, setActiveTab] = useState<"reporting" | "directory">("reporting");

  // Drawer State for Add / Edit
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [editingParty, setEditingParty] = useState<CareOfPartyItem | null>(null);
  const [formCompany, setFormCompany] = useState("");
  const [formPerson, setFormPerson] = useState("");
  const [formPhone, setFormPhone] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState("");
  const [successToast, setSuccessToast] = useState("");

  // Delete Confirm State
  const [deletingParty, setDeletingParty] = useState<CareOfPartyItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const fetchData = async () => {
    try {
      setLoading(true);
      const [partiesRes, jobsRes] = await Promise.all([
        fetch("/api/care-of-parties"),
        fetch("/api/jobs"),
      ]);

      if (partiesRes.ok) {
        const partiesData = await partiesRes.json();
        if (Array.isArray(partiesData.careOfParties)) {
          setParties(partiesData.careOfParties);
        }
      }

      if (jobsRes.ok) {
        const jobsData = await jobsRes.json();
        if (Array.isArray(jobsData)) {
          setJobs(jobsData);
        }
      }
    } catch (err: any) {
      console.error("Failed fetching data in care-of page:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  const openAddDrawer = () => {
    setEditingParty(null);
    setFormCompany("");
    setFormPerson("");
    setFormPhone("");
    setFormError("");
    setIsDrawerOpen(true);
  };

  const openEditDrawer = (party: CareOfPartyItem) => {
    setEditingParty(party);
    setFormCompany(party.companyName);
    setFormPerson(party.personName || "");
    setFormPhone(party.phone || "");
    setFormError("");
    setIsDrawerOpen(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formCompany.trim()) {
      setFormError("Company name is required.");
      return;
    }

    setSubmitting(true);
    setFormError("");

    try {
      const url = editingParty
        ? `/api/care-of-parties/${editingParty.id}`
        : "/api/care-of-parties";
      const method = editingParty ? "PUT" : "POST";

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          companyName: formCompany.trim(),
          personName: formPerson.trim(),
          phone: formPhone.trim() || null,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to save care-of party");

      setIsDrawerOpen(false);
      setSuccessToast(
        editingParty
          ? `Updated "${formCompany.trim()}" successfully`
          : `Added "${formCompany.trim()}" to care-of directory`
      );
      setTimeout(() => setSuccessToast(""), 4000);
      fetchData();
    } catch (err: any) {
      setFormError(err.message || "Failed to save.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!deletingParty) return;
    setIsDeleting(true);
    try {
      const res = await fetch(`/api/care-of-parties/${deletingParty.id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete care-of party");
      setSuccessToast(`Deleted "${deletingParty.companyName}"`);
      setTimeout(() => setSuccessToast(""), 4000);
      setDeletingParty(null);
      fetchData();
    } catch (err: any) {
      alert(err.message || "Failed to delete.");
    } finally {
      setIsDeleting(false);
    }
  };

  // Only jobs that have a Care-Of Party linked or careOfPartyId assigned
  const careOfJobs = useMemo(() => {
    return jobs.filter((j) => Boolean(j.careOfParty || j.careOfPartyId));
  }, [jobs]);

  // Grouped Care-Of reporting analytics
  const careOfGroups = useMemo(() => {
    const groups: Record<
      string,
      {
        partyName: string;
        contactPerson?: string;
        phone?: string;
        partyId?: string;
        jobs: any[];
        totalBilled: number;
        totalCollected: number;
        doneCount: number;
      }
    > = {};

    for (const j of careOfJobs) {
      const key = j.careOfParty?.companyName || "Direct / Independent Customer";
      if (!groups[key]) {
        groups[key] = {
          partyName: key,
          contactPerson: j.careOfParty?.personName,
          phone: j.careOfParty?.phone,
          partyId: j.careOfParty?.id,
          jobs: [],
          totalBilled: 0,
          totalCollected: 0,
          doneCount: 0,
        };
      }
      groups[key].jobs.push(j);

      // Financials: compute invoiced amount from items
      let netBilled = 0;
      if (j.financials?.netBilled !== undefined) {
        netBilled = j.financials.netBilled;
      } else {
        let itemsTotal = 0;
        for (const it of j.items || []) {
          itemsTotal +=
            (it.quantityActual ?? it.quantityPlanned ?? 1) * (it.unitRate || 0);
        }
        netBilled = Math.max(0, itemsTotal - (j.discountAmount || 0));
      }

      const collected = j.financials?.collected ?? 0;

      groups[key].totalBilled += netBilled;
      groups[key].totalCollected += collected;

      if (
        [
          "CompletedPendingVerification",
          "Finalized",
          "Verified",
          "AwaitingFeedback",
        ].includes(j.status)
      ) {
        groups[key].doneCount++;
      }
    }

    return Object.values(groups);
  }, [careOfJobs]);

  // Filtered Care-Of Groups based on search query
  const filteredGroups = useMemo(() => {
    if (!searchQuery.trim()) return careOfGroups;
    const q = searchQuery.toLowerCase();
    return careOfGroups
      .map((grp) => ({
        ...grp,
        jobs: grp.jobs.filter(
          (j) =>
            grp.partyName.toLowerCase().includes(q) ||
            grp.contactPerson?.toLowerCase().includes(q) ||
            j.jobNumber?.toLowerCase().includes(q) ||
            j.manualJobNumber?.toLowerCase().includes(q) ||
            j.customer?.name?.toLowerCase().includes(q) ||
            j.assignedTechnician?.name?.toLowerCase().includes(q)
        ),
      }))
      .filter((grp) => grp.partyName.toLowerCase().includes(q) || grp.jobs.length > 0);
  }, [careOfGroups, searchQuery]);

  // Filtered directory parties
  const filteredParties = useMemo(() => {
    if (!searchQuery.trim()) return parties;
    const q = searchQuery.toLowerCase();
    return parties.filter(
      (p) =>
        p.companyName.toLowerCase().includes(q) ||
        p.personName?.toLowerCase().includes(q) ||
        p.phone?.toLowerCase().includes(q)
    );
  }, [parties, searchQuery]);

  // Grand totals across all care-of jobs
  const grandTotalInvoiced = careOfGroups.reduce((acc, g) => acc + g.totalBilled, 0);
  const grandTotalCollected = careOfGroups.reduce((acc, g) => acc + g.totalCollected, 0);
  const grandBalanceDue = Math.max(0, grandTotalInvoiced - grandTotalCollected);

  return (
    <div className="mx-auto max-w-7xl space-y-4 pb-16">
      {/* Toast Notification */}
      {successToast && (
        <div className="fixed top-5 right-5 z-50 flex items-center gap-2 bg-emerald-900 text-white px-4 py-2.5 rounded-xl shadow-lg border border-emerald-700 animate-in fade-in slide-in-from-top-2 text-xs font-medium">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{successToast}</span>
        </div>
      )}

      <PageHeader
        clean
        title="Care-Of Parties"
        subtitle="Work done for other companies, and what they owe"
        primaryAction={canCreateParty ? { label: "Add Care-Of Party", onClick: openAddDrawer } : undefined}
      />

      <div className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4">
        <Kpi label="Companies" value={parties.length} visual={<IconChip tone="blue"><Building /></IconChip>} note="Saved partners" />
        <Kpi label="Their jobs" value={careOfJobs.length} visual={<IconChip tone="green"><Briefcase /></IconChip>} note="Work orders for them" />
        <Kpi label="Invoiced" value={formatCurrency(grandTotalInvoiced)} visual={<Ring value={grandTotalInvoiced ? (grandTotalCollected / grandTotalInvoiced) * 100 : 0} size={44} label="Collected" className="max-sm:!hidden" />} note={`${formatCurrency(grandTotalCollected)} collected`} />
        <Kpi label="They owe" value={formatCurrency(grandBalanceDue)} tone={grandBalanceDue > 0 ? "red" : undefined} note={grandBalanceDue > 0 ? "Still to settle" : "Nothing pending"} />
      </div>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className={cn(tabRow, "min-w-0 flex-1")}>
          {([["reporting", "Jobs", careOfJobs.length], ["directory", "Companies", parties.length]] as const).map(([id, label, count]) => (
            <button key={id} type="button" aria-current={activeTab === id ? "page" : undefined} onClick={() => setActiveTab(id)} className={tab(activeTab === id)}>{label} <Count>{count}</Count></button>
          ))}
        </div>
        <SearchBox value={searchQuery} onChange={setSearchQuery} placeholder={activeTab === "reporting" ? "Job, technician, customer" : "Company, person, phone"} className="w-full sm:w-64" />
      </div>

      {loading ? (
        <div role="status" className={cn(look.panel, "px-5 py-14 text-center text-sm text-[#63636B]")}>Loading care-of parties...</div>
      ) : activeTab === "reporting" ? (
        filteredGroups.length === 0 ? (
          <div className={look.panel}>
            <Empty icon={<Building />} title={searchQuery ? "No job matches" : "No care-of jobs yet"}>
              {searchQuery ? "Try another job, technician or customer." : "Choose Care-Of when you make a new job and it shows here."}
              {canCreateJob && !searchQuery && <Link href="/jobs/new" className={cn(look.primary, "mx-auto mt-4 !flex w-fit")}><Plus className="h-4 w-4" /> Create Subcontracted Job</Link>}
            </Empty>
          </div>
        ) : (
          filteredGroups.map((grp) => {
            const owed = Math.max(0, grp.totalBilled - grp.totalCollected);
            const done = grp.jobs.length > 0 ? Math.round((grp.doneCount / grp.jobs.length) * 100) : 0;
            return (
              <div key={grp.partyName} className={cn(look.panel, "overflow-hidden")}>
                <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 px-5 py-4">
                  <span className="flex min-w-0 items-center gap-3">
                    <Initials name={grp.partyName} size={36} />
                    <Two main={grp.partyName} sub={[grp.contactPerson, grp.phone].filter(Boolean).join(", ")} />
                  </span>
                  <span className="flex flex-wrap items-center gap-x-7 gap-y-2 text-[13px] text-[#52525B]">
                    <span className="flex items-center gap-2.5"><Meter className="!w-20" label="Jobs done" value={done} />{grp.doneCount} of {grp.jobs.length} done</span>
                    <span>Invoiced <b className="font-semibold tabular-nums text-[#18181B]">{formatCurrency(grp.totalBilled)}</b></span>
                    <span>Collected <b className="font-semibold tabular-nums text-[#18181B]">{formatCurrency(grp.totalCollected)}</b></span>
                    <span>Owes <b className={cn("font-semibold tabular-nums", owed > 0 ? "text-[#B01E42]" : "text-[#18181B]")}>{formatCurrency(owed)}</b></span>
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px]">
                    <thead>
                      <tr>
                        <th className={look.th}>Job</th>
                        <th className={look.th}>Customer</th>
                        <th className={look.th}>Technician</th>
                        <th className={look.th}>Status</th>
                        <th className={cn(look.th, "text-right")}>Invoiced</th>
                        <th className={cn(look.th, "text-right")}>Collected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {grp.jobs.map((j: any) => {
                        let rowBilled = 0;
                        if (j.financials?.netBilled !== undefined) {
                          rowBilled = j.financials.netBilled;
                        } else {
                          let total = 0;
                          for (const it of j.items || []) total += (it.quantityActual ?? it.quantityPlanned ?? 1) * (it.unitRate || 0);
                          rowBilled = Math.max(0, total - (j.discountAmount || 0));
                        }
                        return (
                          <tr key={j.id} className={look.row}>
                            <td className={look.td}><Two main={<Link href={`/jobs/${j.id}`} className={look.link}>{j.jobNumber}</Link>} sub={j.manualJobNumber && `Their number ${j.manualJobNumber}`} /></td>
                            <td className={look.td}><Two main={j.customer?.name} sub={j.customer?.addressText && <span className="block max-w-xs truncate">{j.customer.addressText}</span>} title={j.customer?.addressText || undefined} /></td>
                            <td className={look.td}>{j.assignedTechnician?.name || <span className="text-[#63636B]">Unassigned</span>}</td>
                            <td className={look.td}><Status status={j.status} /></td>
                            <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums")}>{formatCurrency(rowBilled)}</td>
                            <td className={cn(look.td, "whitespace-nowrap text-right tabular-nums")}>{formatCurrency(j.financials?.collected ?? 0)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })
        )
      ) : (
        <div className={cn(look.panel, "overflow-hidden")}>
          {filteredParties.length === 0 ? (
            <Empty icon={<Building />} title={searchQuery ? "No company matches" : "No companies yet"}>
              {searchQuery ? "Try another name, person or phone." : "Save the companies you work for, and they fill in by themselves on a new job."}
              {!searchQuery && canCreateParty && <button type="button" onClick={openAddDrawer} className={cn(look.primary, "mx-auto mt-4 !flex")}><Plus className="h-4 w-4" /> Add First Care-Of Party</button>}
            </Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px]">
                <thead>
                  <tr>
                    <th className={look.th}>Company</th>
                    <th className={look.th}>Contact</th>
                    <th className={look.th}>Jobs</th>
                    <th className={look.th}>Added</th>
                    <th className={look.th}><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>
                  {filteredParties.map((party) => (
                    <tr key={party.id} className={look.row}>
                      <td className={look.td}><span className="flex items-center gap-3"><Initials name={party.companyName} /><span className="font-medium text-[#18181B]">{party.companyName}</span></span></td>
                      <td className={look.td}><Two main={party.personName || "No contact yet"} sub={party.phone} /></td>
                      <td className={cn(look.td, "tabular-nums")}>{party.jobsCount}</td>
                      <td className={cn(look.td, "whitespace-nowrap")}>{formatDateTime(party.createdAt)}</td>
                      <td className={cn(look.td, "text-right")}>
                        {canManageParties && <RowMenu label={`Actions for ${party.companyName}`} items={[{ label: "Edit company", onClick: () => openEditDrawer(party) }, { label: "Delete company", danger: true, onClick: () => setDeletingParty(party) }]} />}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Side Drawer: Add or Edit Care-Of Party */}
      <SideDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        width="max-w-md"
        title={
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-purple-50 text-purple-700 flex items-center justify-center border border-purple-200">
              <Building className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-[#18181B]">
                {editingParty ? "Edit Care-Of Party" : "New Care-Of Party"}
              </h3>
              <p className="text-[11px] text-[#71717A] font-normal">
                {editingParty
                  ? "Update subcontracted partner details"
                  : "Register an organization for auto-complete in job intake"}
              </p>
            </div>
          </div>
        }
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setIsDrawerOpen(false)}
              className="text-xs font-semibold px-4 py-2 rounded-lg text-[#52525B] hover:bg-[#F4F4F5] transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting}
              className="text-xs font-semibold px-4 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A614B] text-white transition shadow-xs disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
            >
              {submitting && (
                <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
              )}
              <span>{editingParty ? "Save Changes" : "Create Organization"}</span>
            </button>
          </div>
        }
      >
        <form onSubmit={handleSubmit} className="space-y-4 pt-1">
          {formError && (
            <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{formError}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Care-Of Company Name <span className="text-rose-500">*</span>
            </label>
            <div className="relative">
              <Building className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                required
                placeholder="e.g. Apex Facilities Group"
                value={formCompany}
                onChange={(e) => setFormCompany(e.target.value)}
                className="w-full text-xs pl-9 pr-3 py-2.5 bg-white rounded-lg border border-[#EDEDED] focus:border-[#0D7A5F] focus:outline-none transition shadow-2xs"
                autoFocus
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Authorized Contact Person
            </label>
            <div className="relative">
              <User className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="e.g. Engr. Usman Khan"
                value={formPerson}
                onChange={(e) => setFormPerson(e.target.value)}
                className="w-full text-xs pl-9 pr-3 py-2.5 bg-white rounded-lg border border-[#EDEDED] focus:border-[#0D7A5F] focus:outline-none transition shadow-2xs"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-[#18181B] mb-1">
              Phone / Mobile Contact Number
            </label>
            <div className="relative">
              <Phone className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder="e.g. +92 300 1234567"
                value={formPhone}
                onChange={(e) => setFormPhone(e.target.value)}
                className="w-full text-xs pl-9 pr-3 py-2.5 bg-white rounded-lg border border-[#EDEDED] focus:border-[#0D7A5F] focus:outline-none transition shadow-2xs font-mono"
              />
            </div>
          </div>

          <div className="p-3 bg-purple-50/60 border border-purple-200/80 rounded-xl text-[11px] text-[#71717A] space-y-1 mt-4">
            <p className="font-semibold text-purple-950 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-purple-600" />
              <span>Automatic Intake Sync</span>
            </p>
            <p>
              Once saved, this partner will immediately appear in the searchable autocomplete dropdown on the New Job intake screen.
            </p>
          </div>
        </form>
      </SideDrawer>

      {/* Delete Confirmation Modal */}
      {deletingParty && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white rounded-2xl border border-[#EDEDED] shadow-xl w-full max-w-sm overflow-hidden p-5 space-y-4 animate-in zoom-in-95">
            <div className="w-10 h-10 rounded-full bg-rose-50 text-rose-600 flex items-center justify-center mx-auto border border-rose-200">
              <Trash2 className="w-5 h-5" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="text-sm font-bold text-[#18181B]">
                Delete "{deletingParty.companyName}"?
              </h3>
              <p className="text-xs text-[#71717A]">
                {deletingParty.jobsCount > 0
                  ? `Warning: This organization is linked to ${deletingParty.jobsCount} work order(s). Deleting it will unlink it from those jobs.`
                  : "This Care-Of party will be permanently removed from your directory."}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setDeletingParty(null)}
                className="w-1/2 text-xs font-semibold py-2 rounded-lg text-[#52525B] hover:bg-[#F4F4F5] transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleDelete}
                disabled={isDeleting}
                className="w-1/2 text-xs font-semibold py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white transition shadow-xs disabled:opacity-60 inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {isDeleting && (
                  <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                )}
                <span>Confirm Delete</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
