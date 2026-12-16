"use client";

/**
 * Settings → Branches (multi-branch slice 04).
 * Super-admin only management: create/edit/deactivate branches and assign a
 * branch admin per branch. Creating a branch clones the main branch chart
 * of accounts into it (server-side, reported back in the success notice).
 * Branch users who land here see their own branch read-only.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import SideDrawer from "@/components/ui/SideDrawer";
import BranchBadge from "@/components/branch/BranchBadge";
import {
  Building2,
  Plus,
  Search,
  CheckCircle2,
  Edit2,
  Trash2,
  ShieldCheck,
  Users,
  Lock,
  Loader2,
} from "lucide-react";

interface BranchAdminRef {
  id: string;
  name: string;
  username: string;
}

interface BranchRow {
  id: string;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  managerName: string | null;
  isMain: boolean;
  isActive: boolean;
  counts?: { users: number; employees: number; accounts: number };
  branchAdmins?: BranchAdminRef[];
}

interface AssignableUser {
  id: string;
  name: string;
  username: string;
  role: string;
  branchId: string | null;
}

interface FormState {
  code: string;
  name: string;
  managerName: string;
  phone: string;
  address: string;
  branchAdminUserId: string;
  isMain: boolean;
  isActive: boolean;
}

const EMPTY_FORM: FormState = {
  code: "",
  name: "",
  managerName: "",
  phone: "",
  address: "",
  branchAdminUserId: "",
  isMain: false,
  isActive: true,
};

const inputClass =
  "w-full bg-[#FAFAFA] border border-[#D4D4D8] rounded-lg px-3.5 py-2.5 text-xs text-[#18181B] font-medium focus:ring-2 focus:ring-[#0D7A5F] focus:bg-white focus:outline-none transition shadow-2xs disabled:opacity-60";
const labelClass = "block text-xs font-semibold text-[#18181B] mb-1.5";

export default function BranchesSettingsPage() {
  const [branches, setBranches] = useState<BranchRow[]>([]);
  const [users, setUsers] = useState<AssignableUser[]>([]);
  const [isSuperAdmin, setIsSuperAdmin] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [search, setSearch] = useState("");
  const [notification, setNotification] = useState("");
  const [errorNotice, setErrorNotice] = useState("");

  const [showDrawer, setShowDrawer] = useState(false);
  const [editing, setEditing] = useState<BranchRow | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/branches", { headers: { Accept: "application/json" } });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not load branches.");
      setBranches(json.branches || []);
      setUsers(json.users || []);
      setIsSuperAdmin(Boolean(json.isSuperAdmin));
      setLoadError("");
    } catch (err: any) {
      setLoadError(err?.message || "Could not load branches.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const mainBranch = branches.find((b) => b.isMain) || null;
  const stats = useMemo(
    () => ({
      total: branches.length,
      active: branches.filter((b) => b.isActive).length,
      withAdmin: branches.filter((b) => (b.branchAdmins || []).length > 0).length,
    }),
    [branches]
  );

  const filtered = branches.filter((b) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return [b.name, b.code, b.managerName || "", b.phone || ""]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  const branchCodeById = useMemo(
    () => Object.fromEntries(branches.map((b) => [b.id, b.code])),
    [branches]
  );

  const openAdd = () => {
    setEditing(null);
    setForm({ ...EMPTY_FORM, isMain: branches.length === 0 });
    setShowDrawer(true);
  };

  const openEdit = (branch: BranchRow) => {
    setEditing(branch);
    setForm({
      code: branch.code,
      name: branch.name,
      managerName: branch.managerName || "",
      phone: branch.phone || "",
      address: branch.address || "",
      branchAdminUserId: branch.branchAdmins?.[0]?.id || "",
      isMain: branch.isMain,
      isActive: branch.isActive,
    });
    setShowDrawer(true);
  };

  const notify = (message: string) => {
    setNotification(message);
    setErrorNotice("");
  };
  const fail = (message: string) => {
    setErrorNotice(message);
    setNotification("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const code = form.code.trim().toUpperCase();
    if (!editing && !/^[A-Z0-9][A-Z0-9_-]{1,15}$/.test(code)) {
      return fail("Branch code must be 2–16 characters: capital letters, numbers, dash or underscore (e.g. LHR-01).");
    }
    if (form.name.trim().length < 2) return fail("Enter the branch name.");

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        managerName: form.managerName.trim(),
        phone: form.phone.trim(),
        address: form.address.trim(),
        branchAdminUserId: form.branchAdminUserId || null,
      };
      let res: Response;
      if (editing) {
        if (form.isMain && !editing.isMain) payload.isMain = true;
        payload.isActive = form.isActive;
        res = await fetch(`/api/branches/${editing.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      } else {
        payload.code = code;
        if (form.isMain && !mainBranch) payload.isMain = true;
        res = await fetch("/api/branches", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not save the branch.");

      if (editing) {
        notify(`Branch '${json.branch?.name || form.name}' updated successfully.`);
      } else {
        const copied = json.coaCopy?.copied;
        notify(
          `Branch '${json.branch?.name || form.name}' created successfully` +
            (typeof copied === "number" && copied > 0
              ? ` — chart of accounts copied from ${mainBranch?.name || "the main branch"} (${copied} accounts).`
              : ".") +
            (json.warning ? ` ${json.warning}` : "")
        );
      }
      setShowDrawer(false);
      await load();
    } catch (err: any) {
      fail(err?.message || "Could not save the branch.");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (branch: BranchRow) => {
    if (branch.isMain && branch.isActive) {
      return fail("The main branch cannot be deactivated.");
    }
    if (
      branch.isActive &&
      !confirm(
        `Deactivate branch '${branch.name}'? Its users will no longer be able to select it; existing records stay untouched.`
      )
    ) {
      return;
    }
    setBusyId(branch.id);
    try {
      const res = branch.isActive
        ? await fetch(`/api/branches/${branch.id}`, { method: "DELETE" })
        : await fetch(`/api/branches/${branch.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ isActive: true }),
          });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not update the branch.");
      notify(`Branch '${branch.name}' ${branch.isActive ? "deactivated" : "reactivated"}.`);
      await load();
    } catch (err: any) {
      fail(err?.message || "Could not update the branch.");
    } finally {
      setBusyId(null);
    }
  };

  const handleHardDelete = async (branch: BranchRow) => {
    if (
      !confirm(
        `Permanently delete empty branch '${branch.name}' (${branch.code})? This cannot be undone.`
      )
    ) {
      return;
    }
    setBusyId(branch.id);
    try {
      const res = await fetch(`/api/branches/${branch.id}?hard=1`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || "Could not delete the branch.");
      notify(`Branch '${branch.name}' deleted.`);
      await load();
    } catch (err: any) {
      fail(err?.message || "Could not delete the branch.");
    } finally {
      setBusyId(null);
    }
  };

  const isEmptyBranch = (b: BranchRow) =>
    !b.isMain &&
    (b.counts?.users || 0) === 0 &&
    (b.counts?.employees || 0) === 0 &&
    (b.counts?.accounts || 0) === 0;

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      <PageHeader
        breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Branches" }]}
        title="Branches"
        subtitle="Branch offices, their managers and branch admins. Super Admins switch scope from the header; branch users stay locked to their own branch."
        actions={
          isSuperAdmin ? (
            <button
              onClick={openAdd}
              className="h-8 px-3.5 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white inline-flex items-center gap-1.5 transition shadow-xs"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Branch
            </button>
          ) : undefined
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button onClick={() => setNotification("")} className="text-emerald-700 hover:text-emerald-900 font-bold">
            ✕
          </button>
        </div>
      )}
      {errorNotice && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-900 text-xs font-medium rounded-lg flex items-center justify-between">
          <span>{errorNotice}</span>
          <button onClick={() => setErrorNotice("")} className="text-rose-700 hover:text-rose-900 font-bold">
            ✕
          </button>
        </div>
      )}

      {loading ? (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-10 text-center text-xs text-[#71717A]">
          <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#0D7A5F]" />
          Loading branches…
        </div>
      ) : loadError ? (
        <div className="bg-white rounded-xl border border-rose-200 shadow-xs p-10 text-center text-xs text-rose-800">
          {loadError}
          <button onClick={load} className="ml-2 font-bold underline">
            Retry
          </button>
        </div>
      ) : !isSuperAdmin ? (
        <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs p-8 space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#18181B]">
            <Lock className="w-4 h-4 text-[#0D7A5F]" />
            Your branch
          </div>
          <p className="text-xs text-[#71717A] max-w-xl">
            Your account is locked to its own branch, so branch management is not available.
            Only a Super Admin can create branches or assign branch admins.
          </p>
          <div className="flex flex-wrap gap-2">
            {branches.map((b) => (
              <BranchBadge key={b.id} branch={b} />
            ))}
            {branches.length === 0 && (
              <span className="text-xs text-[#71717A]">No branch is assigned to your account yet — ask a Super Admin.</span>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Summary tiles */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: "Total branches", value: stats.total, icon: Building2 },
              { label: "Active", value: stats.active, icon: CheckCircle2 },
              { label: "Main branch", value: mainBranch ? mainBranch.code : "—", icon: ShieldCheck },
              { label: "With branch admin", value: stats.withAdmin, icon: Users },
            ].map((tile) => (
              <div key={tile.label} className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs px-4 py-3.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#71717A]">
                  <tile.icon className="w-3.5 h-3.5 text-[#0D7A5F]" />
                  {tile.label}
                </div>
                <div className="mt-1 text-xl font-bold text-[#18181B]">{tile.value}</div>
              </div>
            ))}
          </div>

          {/* Branches table */}
          <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-[#FAFAFA] border-b border-[#E4E4E7] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="relative min-w-[240px] max-w-sm">
                <Search className="w-3.5 h-3.5 text-[#71717A] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  placeholder="Search branches, codes, managers…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-[#D4D4D8] text-xs bg-white text-[#18181B] focus:outline-none focus:ring-1 focus:ring-[#0D7A5F]"
                />
              </div>
              <span className="text-xs font-mono text-[#71717A]">
                Showing {filtered.length} of {branches.length} branches
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="border-b border-[#E4E4E7] text-[11px] font-semibold text-[#71717A] uppercase tracking-wider bg-[#F4F4F5]">
                    <th className="py-3 px-4">Branch</th>
                    <th className="py-3 px-4">Manager / Contact</th>
                    <th className="py-3 px-4 text-center">Users · Staff · Accounts</th>
                    <th className="py-3 px-4">Branch Admin</th>
                    <th className="py-3 px-4 text-center w-24">Status</th>
                    <th className="py-3 px-4 text-right w-44">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E4E7] text-[#18181B]">
                  {filtered.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-[#71717A]">
                        {branches.length === 0
                          ? "No branches yet. Click “Add Branch” to create the main branch."
                          : "No branches match your search."}
                      </td>
                    </tr>
                  ) : (
                    filtered.map((b) => (
                      <tr key={b.id} className="hover:bg-[#FAFAFA] transition">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-sm">{b.name}</span>
                            <span className="rounded border border-[#E4E4E7] bg-[#F4F4F5] px-1 py-px font-mono text-[10px] font-bold text-[#71717A]">
                              {b.code}
                            </span>
                            {b.isMain && (
                              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-px text-[10px] font-bold text-emerald-700">
                                Main
                              </span>
                            )}
                          </div>
                          {b.address && <div className="mt-0.5 text-[11px] text-[#71717A]">{b.address}</div>}
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-medium">{b.managerName || "—"}</div>
                          {b.phone && <div className="text-[11px] text-[#71717A]">{b.phone}</div>}
                        </td>
                        <td className="py-3 px-4 text-center font-mono text-[#52525B]">
                          {b.counts ? `${b.counts.users} · ${b.counts.employees} · ${b.counts.accounts}` : "—"}
                        </td>
                        <td className="py-3 px-4">
                          {(b.branchAdmins || []).length ? (
                            b.branchAdmins!.map((a) => (
                              <div key={a.id} className="font-medium">
                                {a.name} <span className="text-[11px] text-[#71717A]">@{a.username}</span>
                              </div>
                            ))
                          ) : (
                            <span className="text-[#71717A]">Not assigned</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span
                            className={`text-[10px] px-2.5 py-0.5 rounded-full font-bold border font-mono ${
                              b.isActive
                                ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                : "bg-zinc-100 text-zinc-600 border-zinc-200"
                            }`}
                          >
                            {b.isActive ? "Active" : "Inactive"}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              onClick={() => openEdit(b)}
                              title="Edit branch / assign branch admin"
                              className="p-1.5 rounded-lg text-[#71717A] hover:text-[#18181B] hover:bg-[#F4F4F5] transition"
                            >
                              <Edit2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => handleToggleActive(b)}
                              disabled={busyId === b.id || (b.isMain && b.isActive)}
                              title={b.isMain && b.isActive ? "The main branch cannot be deactivated" : b.isActive ? "Deactivate branch" : "Reactivate branch"}
                              className={`text-[11px] px-2 py-1 rounded-md border font-medium transition disabled:opacity-40 ${
                                b.isActive
                                  ? "text-zinc-600 hover:text-zinc-900 border-zinc-200 hover:bg-zinc-100"
                                  : "text-emerald-700 hover:bg-emerald-50 border-emerald-200"
                              }`}
                            >
                              {b.isActive ? "Deactivate" : "Reactivate"}
                            </button>
                            {isEmptyBranch(b) && (
                              <button
                                onClick={() => handleHardDelete(b)}
                                disabled={busyId === b.id}
                                title="Permanently delete this empty branch"
                                className="p-1.5 rounded-lg text-rose-500 hover:text-rose-700 hover:bg-rose-50 transition disabled:opacity-40"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <p className="text-[11px] text-[#71717A]">
            Customers and vendors stay shared across branches. A new branch starts with a copy of
            the main branch chart of accounts (identical core codes), its own cash/bank accounts,
            and its own staff, jobs, stock and payroll data.
          </p>
        </>
      )}

      {/* CREATE / EDIT DRAWER */}
      <SideDrawer
        isOpen={showDrawer}
        onClose={() => setShowDrawer(false)}
        title={editing ? `Edit Branch — ${editing.code}` : "Add Branch"}
        subtitle={
          editing
            ? "Update branch details and its branch admin"
            : "The main branch chart of accounts is copied into the new branch"
        }
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowDrawer(false)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs font-semibold text-[#71717A] hover:bg-[#F4F4F5] transition"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={saving || !form.name.trim() || (!editing && !form.code.trim())}
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] disabled:opacity-50 text-white text-xs font-bold shadow-xs transition inline-flex items-center gap-1.5"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
              {editing ? "Save Branch" : "Create Branch"}
            </button>
          </div>
        }
      >
        <form onSubmit={handleSubmit} className="p-6 space-y-4 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Branch Code *</label>
              <input
                type="text"
                required={!editing}
                disabled={Boolean(editing)}
                autoFocus={!editing}
                placeholder="e.g. LHR-01"
                value={form.code}
                onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
                className={`${inputClass} font-mono uppercase`}
              />
              <p className="text-[11px] text-[#71717A] mt-1.5">
                {editing ? "Code is permanent — transfers reference it." : "2–16 capitals, numbers, dash or underscore."}
              </p>
            </div>
            <div>
              <label className={labelClass}>Branch Name *</label>
              <input
                type="text"
                required
                placeholder="e.g. Lahore Branch"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelClass}>Manager Name</label>
              <input
                type="text"
                placeholder="Branch manager"
                value={form.managerName}
                onChange={(e) => setForm({ ...form, managerName: e.target.value })}
                className={inputClass}
              />
            </div>
            <div>
              <label className={labelClass}>Phone</label>
              <input
                type="text"
                placeholder="+92 …"
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>Address</label>
            <textarea
              rows={2}
              placeholder="Branch address"
              value={form.address}
              onChange={(e) => setForm({ ...form, address: e.target.value })}
              className={inputClass}
            />
          </div>

          <div>
            <label className={labelClass}>Branch Admin</label>
            <select
              value={form.branchAdminUserId}
              onChange={(e) => setForm({ ...form, branchAdminUserId: e.target.value })}
              className={inputClass}
            >
              <option value="">Not assigned</option>
              {users.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name} (@{u.username} · {u.role}
                  {u.branchId && branchCodeById[u.branchId] ? ` · ${branchCodeById[u.branchId]}` : ""})
                </option>
              ))}
            </select>
            <p className="text-[11px] text-[#71717A] mt-1.5">
              The selected user becomes <strong>branch_admin</strong> locked to this branch with
              full permissions inside it. Clearing the assignment returns them to the manager role
              in this branch. Super Admins cannot be assigned here.
            </p>
          </div>

          {(!mainBranch || (editing && !editing.isMain)) && (
            <label className="flex items-start gap-2 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form.isMain}
                onChange={(e) => setForm({ ...form, isMain: e.target.checked })}
                className="mt-0.5 accent-[#0D7A5F]"
              />
              <span>
                <span className="font-semibold text-[#18181B]">Make this the main branch</span>
                <span className="block text-[11px] text-[#71717A]">
                  {mainBranch
                    ? `Main-branch status moves from ${mainBranch.name} (${mainBranch.code}) to this branch. Legacy records stay with the old main branch.`
                    : "The main branch owns all pre-multi-branch records."}
                </span>
              </span>
            </label>
          )}

          {editing && !editing.isMain && (
            <label className="flex items-start gap-2 rounded-lg border border-[#E4E4E7] bg-[#FAFAFA] px-3 py-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={form.isActive}
                onChange={(e) => setForm({ ...form, isActive: e.target.checked })}
                className="mt-0.5 accent-[#0D7A5F]"
              />
              <span>
                <span className="font-semibold text-[#18181B]">Active</span>
                <span className="block text-[11px] text-[#71717A]">
                  Inactive branches cannot be selected in the branch switcher.
                </span>
              </span>
            </label>
          )}
        </form>
      </SideDrawer>
    </div>
  );
}
