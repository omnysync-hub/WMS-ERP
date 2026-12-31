"use client";

import React, { useEffect, useRef, useState } from "react";
import PageHeader from "@/components/layout/PageHeader";
import { Count, Dot, Initials, look, tab, tabRow } from "@/components/ui/Look";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import { notify as notifyToast } from "@/lib/notify";
import SearchableSelect from "@/components/ui/SearchableSelect";
import SideDrawer from "@/components/ui/SideDrawer";
import PasswordField from "@/components/ui/PasswordField";
import {
  FormField,
  INVALID_FIELD_CLS,
  focusFirstInvalidField,
} from "@/components/ui/form";
import { passwordSatisfiesPolicy } from "@/lib/passwordRules";
import { cn } from "@/lib/utils";
import { useRole, SystemUser, RoleType } from "@/contexts/RoleContext";
import { PERMISSION_GROUPS, ALL_PERMISSION_KEYS } from "@/lib/permissions";
import { ERP_ROLE_OPTIONS } from "@/lib/auth/erpRoles";
import {
  Users,
  ShieldCheck,
  Plus,
  Search,
  CheckCircle2,
  AlertTriangle,
  Lock,
  Unlock,
  Edit2,
  Trash2,
  Sliders,
  Briefcase,
  MapPin,
  Package,
  ShoppingCart,
  CreditCard,
  UserCheck,
  Check,
  X,
  Layers,
  Sparkles,
  User,
  Filter,
  KeyRound,
  Copy,
} from "lucide-react";

export default function UsersAndRolesSettingsPage() {
  const {
    activeRole,
    currentRole,
    setRole,
    availablePersonas,
    rolePermissions,
    updateRolePermissions,
    toggleRolePermission,
    createRole,
    deleteRole,
    resetRolePermissions,
    roleDefinitions,
    hasPermission,
    users,
    activeUser,
    setActiveUserId,
    createUser,
    updateUser,
    toggleUserStatus,
    deleteUser,
    setUserPermissionOverride,
    ensureAdminData,
  } = useRole();
  // This screen is the one consumer of the all-users + all-roles data; it is
  // loaded lazily here instead of in the session bootstrap (perf round 2).
  useEffect(() => {
    void ensureAdminData();
  }, [ensureAdminData]);
  const roleDisplayName = (role: string, fallback?: string) =>
    roleDefinitions.find((item) => item.key === role)?.label ||
    ERP_ROLE_OPTIONS.find((item) => item.key === role)?.label ||
    fallback ||
    role.replace(/_/g, " ");
  const canManageRoles = activeRole === "admin" || hasPermission("settings.manage_roles");
  const canManageUsers = activeRole === "admin" || hasPermission("settings.manage_users");
  // Technicians sign in via the mobile app; only web roles can be assigned to ERP users.
  const isAdminActor = activeRole === "admin";
  // Non-admins cannot create/grant administrator accounts (API 403) — don't offer it.
  const assignableRoles = availablePersonas.filter(
    (p) => p.role !== "technician" && (isAdminActor || p.role !== "admin")
  );
  const activeAdminCount = users.filter((u) => u.role === "admin" && u.status === "active").length;
  const [overrideUser, setOverrideUser] = useState<SystemUser | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; message: string; confirmLabel: string; danger?: boolean; action: () => void } | null>(null);
  const [overrideDraft, setOverrideDraft] = useState<Record<string, boolean>>({});
  const [savingOverrides, setSavingOverrides] = useState(false);
  const openOverrides = (user: SystemUser) => {
    setOverrideUser(user);
    setOverrideDraft({ ...(user.permissionOverrides || {}) });
  };
  const saveOverrides = async () => {
    if (!overrideUser) return;
    setSavingOverrides(true);
    try {
      await updateUser(overrideUser.id, { permissionOverrides: overrideDraft });
      notify(`Permission overrides saved for @${overrideUser.username}`);
      setOverrideUser(null);
    } catch (error) {
      notifyToast.error(error instanceof Error ? error.message : "Could not save overrides");
    } finally {
      setSavingOverrides(false);
    }
  };
  const runRoleChange = async (fn: () => Promise<void>, success: string) => {
    try {
      await fn();
      notify(success);
    } catch (error) {
      notifyToast.error(error instanceof Error ? error.message : "Could not save the role");
    }
  };

  const [activeTab, setActiveTab] = useState<"users" | "roles" | "overrides">("users");
  const [selectedRoleKey, setSelectedRoleKey] = useState<string>("storekeeper");
  const [userSearch, setUserSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");
  const [notification, setNotification] = useState("");

  // Modals
  const [showAddUserModal, setShowAddUserModal] = useState(false);
  const [editingUser, setEditingUser] = useState<SystemUser | null>(null);
  const [showCreateRoleModal, setShowCreateRoleModal] = useState(false);
  const [selectedUserForOverride, setSelectedUserForOverride] = useState<SystemUser | null>(null);

  // New User Form State
  const [formName, setFormName] = useState("");
  const [formEmail, setFormEmail] = useState("");
  const [formPhone, setFormPhone] = useState("");
  const [formUsername, setFormUsername] = useState("");
  const [formPassword, setFormPassword] = useState("");
  const [formRole, setFormRole] = useState<RoleType>("call_center");
  const [formDesignation, setFormDesignation] = useState("");
  const [formDepartment, setFormDepartment] = useState("Customer Care & Operations");
  const [formStatus, setFormStatus] = useState<"active" | "suspended">("active");

  // Inline validation state for the create/edit user form: errors render
  // under each field (on blur, live while typing, all at once on submit)
  // instead of a lone alert after clicking Create.
  const [userFormSubmitAttempted, setUserFormSubmitAttempted] = useState(false);
  const [userFormTouched, setUserFormTouched] = useState<Record<string, boolean>>({});
  const [userFormError, setUserFormError] = useState("");
  const userFormRef = useRef<HTMLFormElement>(null);
  const touchUserField = (key: string) =>
    setUserFormTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
  const showUserError = (key: string, error: string | null) =>
    Boolean(error) && (Boolean(userFormTouched[key]) || userFormSubmitAttempted);

  // These mirror the server-side checks in POST /api/users and
  // PATCH /api/users/[id] exactly (same patterns, same messages).
  const formNameError =
    formName.trim().length > 0 && (formName.trim().length < 2 || formName.trim().length > 100)
      ? "Full name must be between 2 and 100 characters if provided."
      : null;
  const formUsernameError = !formUsername.trim()
    ? "Username is required."
    : !/^[a-z0-9][a-z0-9._-]{2,39}$/.test(formUsername.trim().toLowerCase())
      ? "Username must be 3–40 characters using letters, numbers, dot, dash, or underscore."
      : null;
  const formEmailError = !formEmail.trim()
    ? "Email is required."
    : !/^\S+@\S+\.\S+$/.test(formEmail.trim())
      ? "Enter a valid email address."
      : null;
  const formPhoneError =
    formPhone.trim() && !/^[+\d][\d\s-]{6,29}$/.test(formPhone.trim())
      ? "Enter a valid phone number."
      : null;
  const formPasswordInvalid = editingUser
    ? formPassword.length > 0 && !passwordSatisfiesPolicy("web", formPassword)
    : !passwordSatisfiesPolicy("web", formPassword);

  // New Role Form State
  const [newRoleKey, setNewRoleKey] = useState("");
  const [newRoleName, setNewRoleName] = useState("");
  const [newRoleDesignation, setNewRoleDesignation] = useState("");
  const [newRoleDepartment, setNewRoleDepartment] = useState("");
  const [newRoleDesc, setNewRoleDesc] = useState("");
  const [cloneFromRole, setCloneFromRole] = useState<string>("call_center");
  const [roleFormError, setRoleFormError] = useState("");

  const notify = (msg: string) => {
    setNotification(msg);
    setTimeout(() => setNotification(""), 4000);
  };

  // Quick Reset Password Modal State
  const [resetPasswordUser, setResetPasswordUser] = useState<SystemUser | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState("");
  const [resetShowPassword, setResetShowPassword] = useState(true);
  const [resetCopied, setResetCopied] = useState(false);
  const [resetSubmitting, setResetSubmitting] = useState(false);

  const generateCompliantPassword = () => {
    const chars = "abcdefghjkmnpqrstuvwxyz";
    const uppers = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    const numbers = "23456789";
    let rand = "";
    for (let i = 0; i < 4; i++) rand += chars[Math.floor(Math.random() * chars.length)];
    const up = uppers[Math.floor(Math.random() * uppers.length)] + uppers[Math.floor(Math.random() * uppers.length)];
    const num = numbers[Math.floor(Math.random() * numbers.length)] + numbers[Math.floor(Math.random() * numbers.length)];
    return `Workman#${up}${rand}${num}!`;
  };

  const handleOpenResetPassword = (user: SystemUser) => {
    setResetPasswordUser(user);
    setResetPasswordValue(generateCompliantPassword());
    setResetShowPassword(true);
    setResetCopied(false);
  };

  const handlePerformResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetPasswordUser || !resetPasswordValue.trim()) return;
    setResetSubmitting(true);
    try {
      await updateUser(resetPasswordUser.id, { password: resetPasswordValue.trim() });
      notify(`Password for @${resetPasswordUser.username} successfully updated!`);
      setResetPasswordUser(null);
      setResetPasswordValue("");
    } catch (err: any) {
      notifyToast.error(err instanceof Error ? err.message : "Failed to reset password");
    } finally {
      setResetSubmitting(false);
    }
  };

  const resetUserFormValidation = () => {
    setUserFormSubmitAttempted(false);
    setUserFormTouched({});
    setUserFormError("");
  };

  const handleOpenAddUser = () => {
    setEditingUser(null);
    setFormName("");
    setFormEmail("");
    setFormPhone("");
    setFormUsername("");
    setFormPassword("");
    setFormRole("call_center");
    setFormDesignation("Operations Coordinator");
    setFormDepartment("Customer Care & Operations");
    setFormStatus("active");
    resetUserFormValidation();
    setShowAddUserModal(true);
  };

  const handleOpenEditUser = (user: SystemUser) => {
    setEditingUser(user);
    setFormName(user.name);
    setFormEmail(user.email);
    setFormPhone(user.phone || "");
    setFormUsername(user.username);
    setFormPassword("");
    setFormRole(user.role);
    setFormDesignation(user.designation);
    setFormDepartment(user.department);
    setFormStatus(user.status);
    resetUserFormValidation();
    setShowAddUserModal(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setUserFormSubmitAttempted(true);
    setUserFormError("");
    if (formNameError || formUsernameError || formEmailError || formPhoneError || formPasswordInvalid) {
      // Highlight every invalid field inline and jump to the first one —
      // no lone alert for a validation problem the form can point at.
      focusFirstInvalidField(userFormRef.current);
      return;
    }

    const persona = availablePersonas.find((p) => p.role === formRole);
    const badgeColor = persona?.badgeColor || "bg-teal-600 text-white";

    try {
      if (editingUser) {
        await updateUser(editingUser.id, {
          name: formName.trim(),
          email: formEmail.trim(),
          phone: formPhone.trim(),
          username: formUsername.trim(),
          role: formRole,
          designation: formDesignation.trim(),
          department: formDepartment.trim(),
          status: formStatus,
          badgeColor,
          ...(formPassword ? { password: formPassword } : {}),
        });
        notify(`User '@${formUsername}' updated successfully`);
      } else {
        await createUser({
          name: formName.trim(),
          email: formEmail.trim(),
          phone: formPhone.trim(),
          username: formUsername.trim(),
          role: formRole,
          designation: formDesignation.trim(),
          department: formDepartment.trim(),
          status: formStatus,
          avatar: (formName.trim()
            ? formName.split(" ").map((n) => n[0]).join("").slice(0, 2)
            : formUsername.slice(0, 2)
          ).toUpperCase(),
          badgeColor,
          password: formPassword,
        });
        notify(`New user '@${formUsername}' created successfully`);
      }
      setShowAddUserModal(false);
    } catch (error) {
      setUserFormError(error instanceof Error ? error.message : "Could not save this user");
    }
  };

  const handleCreateRoleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanKey = newRoleKey.trim().toLowerCase().replace(/[\s-]+/g, "_");
    const roleError = !cleanKey || !newRoleName.trim()
      ? "Role key and display name are required."
      : !/^[a-z][a-z0-9_]{2,39}$/.test(cleanKey)
        ? "Role key must be 3-40 characters: lowercase letters, numbers and underscores, starting with a letter."
        : availablePersonas.some((p) => p.role === cleanKey)
          ? `Role key '${cleanKey}' already exists.`
          : "";
    if (roleError) {
      setRoleFormError(roleError);
      return notifyToast.warning(roleError);
    }
    setRoleFormError("");

    const clonedPermissions = rolePermissions[cloneFromRole] || {};

    try {
    await createRole(
      {
        id: `role-${cleanKey}-${Date.now().toString().slice(-4)}`,
        name: newRoleName.trim(),
        role: cleanKey,
        designation: newRoleDesignation.trim() || newRoleName.trim(),
        department: newRoleDepartment.trim() || "Operations",
        email: `${cleanKey}@company.com`,
        avatar: cleanKey.slice(0, 2).toUpperCase(),
        badgeColor: "bg-indigo-600 text-white",
        description: newRoleDesc.trim() || `Custom defined ERP role for ${newRoleName}`,
        primaryModules: ["Jobs", "Inventory"],
      },
      clonedPermissions
    );
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Could not create the role";
      setRoleFormError(msg);
      return notifyToast.error(msg);
    }

    setSelectedRoleKey(cleanKey);
    setShowCreateRoleModal(false);
    notify(`Custom role '${newRoleName}' created and configured with cloned permissions`);
  };

  const handleEnableAllForGroup = (roleKey: string, groupKeys: string[]) => {
    const patch: Record<string, boolean> = {};
    groupKeys.forEach((k) => (patch[k] = true));
    void runRoleChange(() => updateRolePermissions(roleKey, patch), `All sub-parts enabled for ${roleKey}`);
  };

  const handleDisableAllForGroup = (roleKey: string, groupKeys: string[]) => {
    const patch: Record<string, boolean> = {};
    groupKeys.forEach((k) => (patch[k] = false));
    void runRoleChange(() => updateRolePermissions(roleKey, patch), `All sub-parts disabled for ${roleKey}`);
  };

  const filteredUsers = users.filter((u) => {
    const matchRole = roleFilter === "all" || u.role === roleFilter;
    const q = userSearch.toLowerCase();
    const matchSearch =
      !q ||
      u.name.toLowerCase().includes(q) ||
      u.username.toLowerCase().includes(q) ||
      u.email.toLowerCase().includes(q) ||
      u.designation.toLowerCase().includes(q);
    return matchRole && matchSearch;
  });

  const getModuleIcon = (iconName: string) => {
    switch (iconName) {
      case "Briefcase":
        return <Briefcase className="w-4 h-4 text-blue-600" />;
      case "MapPin":
        return <MapPin className="w-4 h-4 text-emerald-600" />;
      case "Package":
        return <Package className="w-4 h-4 text-amber-600" />;
      case "ShoppingCart":
        return <ShoppingCart className="w-4 h-4 text-purple-600" />;
      case "CreditCard":
        return <CreditCard className="w-4 h-4 text-teal-600" />;
      case "UserCheck":
        return <UserCheck className="w-4 h-4 text-rose-600" />;
      default:
        return <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />;
    }
  };

  // A2: without either split permission never render the seed directory /
  // built-in matrix as if it were real server state.
  if (!canManageUsers && !canManageRoles) {
    return (
      <div className="space-y-6 max-w-7xl mx-auto">
        <PageHeader
          breadcrumbs={[{ label: "Settings", href: "/settings" }, { label: "Users & Granular Role Permissions" }]}
          title="Software Settings: User Accounts & Granular Role Access"
        />
        <div className="p-4 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-900">
          You do not have permission to manage users or roles (needs settings.manage_users or settings.manage_roles).
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5 max-w-7xl mx-auto">
      <ConfirmDialog
        open={!!pendingConfirm}
        title={pendingConfirm?.title || ""}
        message={pendingConfirm?.message || ""}
        confirmLabel={pendingConfirm?.confirmLabel || "Confirm"}
        danger={!!pendingConfirm?.danger}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={() => { const a = pendingConfirm?.action; setPendingConfirm(null); a?.(); }}
      />
      <PageHeader
        clean
        title="Users & Roles"
        subtitle={<>Signed in as {activeUser.name} ({roleDisplayName(activeRole)}, {activeUser.username}). Changes apply to people&apos;s menus and buttons right away.{activeUser.status === "suspended" && <strong className="ml-1 font-medium text-[#B01E42]">This account is suspended.</strong>}</>}
        actions={
          <>
            {canManageRoles && <button type="button" onClick={() => setShowCreateRoleModal(true)} className={look.btn}><Plus className="h-4 w-4" /> New User Role</button>}
            {canManageUsers && <button type="button" onClick={handleOpenAddUser} className={look.primary}><Plus className="h-4 w-4" /> Create New User</button>}
          </>
        }
      />

      {notification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-medium rounded-lg flex items-center justify-between animate-in fade-in duration-150">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            {notification}
          </span>
          <button
            onClick={() => setNotification("")}
            className="text-emerald-700 hover:text-emerald-900 font-bold"
          >
            ✕
          </button>
        </div>
      )}

      <div className={tabRow}>
        <button type="button" onClick={() => setActiveTab("users")} aria-current={activeTab === "users" ? "page" : undefined} className={tab(activeTab === "users")}>User accounts <Count>{users.length}</Count></button>
        <button type="button" onClick={() => setActiveTab("roles")} aria-current={activeTab === "roles" ? "page" : undefined} className={tab(activeTab === "roles")}>Permission matrix</button>
      </div>

      {/* TAB 1: USER ACCOUNTS DIRECTORY */}
      {activeTab === "users" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-80">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#71717A]" />
              <input type="search" aria-label="Search users" placeholder="Search name, username, email" value={userSearch} onChange={(e) => setUserSearch(e.target.value)} className={cn(look.input, "h-9 pl-9")} />
            </div>
            <div className="w-full sm:w-60">
              <SearchableSelect
                value={roleFilter}
                onChange={setRoleFilter}
                placeholder="All Roles"
                searchPlaceholder="Filter role..."
                options={[
                  { value: "all", label: `All Roles (${users.length} users)` },
                  ...availablePersonas.map((p) => ({
                    value: p.role,
                    label: `${roleDisplayName(p.role, p.name)} (${users.filter((u) => u.role === p.role).length})`,
                    subLabel: p.role,
                  })),
                ]}
              />
            </div>
            <span className="flex gap-4 sm:ml-auto">
              <Dot tone="green">{users.filter((u) => u.status === "active").length} active</Dot>
              <Dot>{users.filter((u) => u.status === "suspended").length} suspended</Dot>
            </span>
          </div>

          <div className={cn(look.panel, "overflow-x-auto")}>
            <table className="w-full min-w-[960px] border-collapse text-left">
              <thead>
                <tr>
                  <th className={look.th}>User</th>
                  <th className={look.th}>Role</th>
                  <th className={look.th}>Department</th>
                  <th className={look.th}>Access</th>
                  <th className={look.th}><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.map((u) => {
                  const isActive = u.status === "active";
                  const isSelf = u.id === activeUser.id;
                  const isAdminTarget = u.role === "admin";
                  const isLastActiveAdmin = isAdminTarget && isActive && activeAdminCount <= 1;
                  const canToggleAccess =
                    canManageUsers && !isSelf && (!isAdminTarget || isAdminActor) && !(isActive && isLastActiveAdmin);
                  const toggleTitle = !canManageUsers
                    ? "Needs settings.manage_users"
                    : isSelf
                      ? "You cannot suspend your own account"
                      : isAdminTarget && !isAdminActor
                        ? "Only an administrator can change an administrator account"
                        : isActive && isLastActiveAdmin
                          ? "The last active administrator cannot be suspended"
                          : isActive
                            ? "Click to suspend account access"
                            : "Click to restore account access";
                  const canEditTarget = canManageUsers && (!isAdminTarget || isAdminActor);
                  return (
                    <tr key={u.id} className={look.row}>
                      <td className={look.td}>
                        <span className="flex items-center gap-3">
                          <Initials name={u.name || u.username} size={34} />
                          <span className="min-w-0">
                            <span className="block whitespace-nowrap font-medium text-[#18181B]">
                              {u.name || u.designation || "Staff user"}
                              {isSelf && <span className="ml-1.5 text-[13px] font-normal text-[#0B6B53]">You</span>}
                            </span>
                            <span className="block max-w-[230px] truncate text-[13px] text-[#63636B]" title={u.email}>@{u.username}, {u.email}</span>
                          </span>
                        </span>
                      </td>
                      <td className={look.td}>
                        <span className="block font-medium capitalize text-[#18181B]">{roleDisplayName(u.role)}</span>
                        <span className="block text-[13px] text-[#63636B]">Reports to {u.reportingManager ? u.reportingManager.name : "\u2014"}</span>
                      </td>
                      <td className={look.td}>
                        <span className="block font-medium text-[#18181B]">{u.linkedEmployee?.department || u.department}</span>
                        <span className="block text-[13px] text-[#63636B]">{u.linkedEmployee?.designation || u.designation}</span>
                        {u.linkedEmployee ? (
                          <a href={`/hrm/employees/${u.linkedEmployee.id}`} className="block text-[13px] text-[#0B6B53] hover:underline">HR: {u.linkedEmployee.name}{u.linkedEmployee.active ? "" : " (inactive)"}</a>
                        ) : (
                          <span className="block text-[13px] text-[#8A5200]">No HR employee linked</span>
                        )}
                      </td>
                      <td className={look.td}>
                        <span className="flex items-center gap-2.5">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={isActive}
                            aria-label={`Access for ${u.name || u.username}`}
                            disabled={!canToggleAccess}
                            onClick={() => toggleUserStatus(u.id).catch((error) => notifyToast.error(error.message))}
                            title={toggleTitle}
                            className={cn("relative h-5 w-9 shrink-0 rounded-full transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D7A5F] focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50", isActive ? "bg-[#0D7A5F]" : "bg-[#8A8F99]")}
                          >
                            <span aria-hidden className={cn("absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all", isActive ? "left-[18px]" : "left-0.5")} />
                          </button>
                          <Dot tone={isActive ? "green" : "red"}>{isActive ? "Active" : "Suspended"}</Dot>
                        </span>
                      </td>
                      <td className={look.td}>
                        <div className="flex items-center justify-end gap-1.5">
                          {canEditTarget && <button type="button" onClick={() => handleOpenResetPassword(u)} className={look.btn} title={`Reset password for @${u.username}`}>Reset Password</button>}
                          {canManageUsers && !(isSelf && !isAdminActor) && (
                            <button type="button" onClick={() => openOverrides(u)} className={look.btn} title={`Permissions for @${u.username} only`}>
                              Permissions{u.permissionOverrides && Object.keys(u.permissionOverrides).length ? ` (${Object.keys(u.permissionOverrides).length})` : ""}
                            </button>
                          )}
                          {canEditTarget && <button type="button" onClick={() => handleOpenEditUser(u)} className={look.icon} title="Edit user" aria-label={`Edit ${u.name || u.username}`}><Edit2 className="h-4 w-4" /></button>}
                          {canManageUsers && u.role !== "admin" && !isSelf && (
                            <button
                              type="button"
                              onClick={() =>
                                setPendingConfirm({
                                  title: `Delete user @${u.username}?`,
                                  message: "Their login is removed immediately. This cannot be undone; suspend the account instead if access may be restored.",
                                  confirmLabel: "Delete user",
                                  danger: true,
                                  action: () => deleteUser(u.id).catch((error) => notifyToast.error(error.message)),
                                })
                              }
                              className={cn(look.icon, "hover:text-[#B01E42]")}
                              title="Delete user"
                              aria-label={`Delete ${u.name || u.username}`}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: ROLES & GRANULAR PERMISSION MATRIX */}
      {activeTab === "roles" && (
        <div className="space-y-6">
          {/* Role Selector Header */}
          <div className="bg-white p-4 rounded-[10px] border border-[#E9EAEE]">
            <div className="flex items-center justify-between pb-3 mb-3 border-b border-[#E9EAEE]">
              <div>
                <h3 className="text-[13px] font-medium text-[#18181B]">
                  Role to set up
                </h3>
                <p className="text-[13px] text-[#63636B] mt-0.5">
                  Switch each action on or off for this role
                </p>
              </div>

              {canManageRoles && (
                <button
                  onClick={() => setShowCreateRoleModal(true)}
                  className="px-3 py-1.5 bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-[13px] font-medium rounded-lg transition inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" /> Create Custom Role
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 overflow-x-auto pb-1">
              {availablePersonas.map((p) => {
                const isSelected = selectedRoleKey === p.role;
                return (
                  <button
                    key={p.role}
                    type="button"
                    onClick={() => setSelectedRoleKey(p.role)}
                    className={`py-2 px-3.5 rounded-xl border text-xs font-bold transition whitespace-nowrap flex items-center gap-2 ${
                      isSelected
                        ? "bg-[#0D7A5F]/10 border-[#0D7A5F] text-[#0D7A5F]"
                        : "bg-[#FBFBFC] border-[#E9EAEE] text-[#63636B] hover:border-slate-300"
                    }`}
                  >
                    <span className="w-2 h-2 rounded-full bg-current" />
                    <span>{roleDisplayName(p.role, p.name)}</span>
                    <span className="text-[13px] tabular-nums font-normal opacity-70">({p.role})</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Active Role Meta Card */}
          {(() => {
            const persona = availablePersonas.find((p) => p.role === selectedRoleKey);
            const currentPerms = rolePermissions[selectedRoleKey] || {};
            const totalPermsCount = ALL_PERMISSION_KEYS.length;
            const enabledCount = ALL_PERMISSION_KEYS.filter((k) => currentPerms[k]).length;

            return (
              <div className="p-4 bg-slate-50 border border-slate-200 rounded-[10px] flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-[#18181B]">{persona?.name || selectedRoleKey}</span>
                    <span className="text-[13px] px-2 py-0.2 rounded-full tabular-nums font-medium bg-white text-slate-800 border border-slate-300">
                      {selectedRoleKey}
                    </span>
                  </div>
                  <p className="text-[13px] text-[#63636B] mt-1">{persona?.description}</p>
                  {selectedRoleKey === "admin" && (
                    <p className="text-[13px] text-purple-800 mt-1 font-semibold">
                      Administrator always has every permission and cannot be edited.
                    </p>
                  )}
                  {(() => {
                    const def = roleDefinitions.find((r) => r.key === selectedRoleKey);
                    if (!def) return null;
                    return (
                      <div className="flex items-center gap-2 mt-2 text-[13px]">
                        <span className="text-[#63636B]">
                          {def.userCount ?? 0} user(s){def.updatedBy ? ` · last changed by ${def.updatedBy}` : ""}
                        </span>
                        {def.isSystem && def.customized && canManageRoles && (
                          <button
                            type="button"
                            onClick={() =>
                              setPendingConfirm({
                                title: `Reset '${def.label}' permissions?`,
                                message: "All custom permission changes for this role are replaced with the built-in defaults, effective immediately for its users.",
                                confirmLabel: "Reset to defaults",
                                danger: true,
                                action: () => void runRoleChange(() => resetRolePermissions(def.key), `${def.label} reset to defaults`),
                              })
                            }
                            className="px-2 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 font-semibold"
                          >
                            Reset to defaults
                          </button>
                        )}
                        {!def.isSystem && canManageRoles && (
                          <button
                            type="button"
                            onClick={() =>
                              setPendingConfirm({
                                title: `Delete role '${def.label}'?`,
                                message: "Users must be moved off this role first. The role and its permission set are removed permanently.",
                                confirmLabel: "Delete role",
                                danger: true,
                                action: () =>
                                  void runRoleChange(async () => {
                                    await deleteRole(def.key);
                                    setSelectedRoleKey("manager");
                                  }, `Role '${def.label}' deleted`),
                              })
                            }
                            className="px-2 py-0.5 rounded border border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100 font-semibold"
                          >
                            Delete role
                          </button>
                        )}
                      </div>
                    );
                  })()}
                </div>

                <div className="flex items-center gap-3">
                  <div className="text-right">
                    <div className="whitespace-nowrap text-[13px] font-medium tabular-nums text-[#18181B]">
                      {enabledCount} / {totalPermsCount} Enabled
                    </div>
                    <div className="text-[13px] text-[#63636B]">Permissions</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleEnableAllForGroup(selectedRoleKey, ALL_PERMISSION_KEYS)}
                      disabled={!canManageRoles || selectedRoleKey === "admin"}
                      title={selectedRoleKey === "admin" ? "Administrator always has every permission" : !canManageRoles ? "Needs settings.manage_roles" : undefined}
                      className={look.btn}
                    >
                      Enable All
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDisableAllForGroup(selectedRoleKey, ALL_PERMISSION_KEYS)}
                      disabled={!canManageRoles || selectedRoleKey === "admin"}
                      title={selectedRoleKey === "admin" ? "Administrator always has every permission" : !canManageRoles ? "Needs settings.manage_roles" : undefined}
                      className={look.btn}
                    >
                      Disable All
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Granular Permission Groups Matrix */}
          <div className="space-y-6">
            {PERMISSION_GROUPS.map((group) => {
              const groupKeys = group.permissions.map((p) => p.key);
              const currentPerms = rolePermissions[selectedRoleKey] || {};
              const groupEnabledCount = groupKeys.filter((k) => currentPerms[k]).length;

              return (
                <div
                  key={group.id}
                  className="bg-white rounded-[10px] border border-[#E9EAEE] overflow-hidden"
                >
                  {/* Module Header */}
                  <div className="px-5 py-3.5 bg-[#FBFBFC] border-b border-[#E9EAEE] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="p-1.5 rounded-lg bg-white border border-[#E9EAEE]">
                        {getModuleIcon(group.iconName)}
                      </div>
                      <div>
                        <h4 className="text-[13px] font-medium text-[#18181B] flex items-center gap-2">
                          <span>{group.name}</span>
                          <span className="text-[13px] tabular-nums px-2 py-0.2 rounded-full bg-slate-100 text-slate-700">
                            {groupEnabledCount}/{group.permissions.length} on
                          </span>
                        </h4>
                        <p className="text-[13px] text-[#63636B] mt-0.5">{group.description}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleEnableAllForGroup(selectedRoleKey, groupKeys)}
                      disabled={!canManageRoles || selectedRoleKey === "admin"}
                      title={selectedRoleKey === "admin" ? "Administrator always has every permission" : !canManageRoles ? "Needs settings.manage_roles" : undefined}
                        className="text-[13px] font-semibold text-emerald-700 hover:underline px-2 py-0.5 rounded hover:bg-emerald-50"
                      >
                        All on
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDisableAllForGroup(selectedRoleKey, groupKeys)}
                      disabled={!canManageRoles || selectedRoleKey === "admin"}
                      title={selectedRoleKey === "admin" ? "Administrator always has every permission" : !canManageRoles ? "Needs settings.manage_roles" : undefined}
                        className="text-[13px] font-semibold text-rose-600 hover:underline px-2 py-0.5 rounded hover:bg-rose-50"
                      >
                        All off
                      </button>
                    </div>
                  </div>

                  {/* Sub-Parts Grid */}
                  <div className="divide-y divide-[#F0F1F4]">
                    {group.permissions.map((perm) => {
                      const isGranted = Boolean(currentPerms[perm.key]);

                      return (
                        <div
                          key={perm.key}
                          className="p-4 flex items-center justify-between hover:bg-[#FBFBFC] transition gap-4 text-[13px]"
                        >
                          <div className="max-w-2xl">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-[#18181B]">{perm.label}</span>
                              <span className="text-[13px] tabular-nums text-[#63636B]">({perm.key})</span>
                            </div>
                            <p className="text-[13px] text-[#63636B] mt-0.5">{perm.description}</p>
                          </div>

                          {/* Interactive Toggle Switch */}
                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              className={`text-[13px] font-medium ${
                                isGranted ? "text-emerald-700" : "text-[#63636B]"
                              }`}
                            >
                              {isGranted ? "Allowed" : "Blocked"}
                            </span>
                            <button
                              type="button"
                              disabled={selectedRoleKey === "admin" || !canManageRoles}
                              title={selectedRoleKey === "admin" ? "Administrator always has every permission and cannot be edited" : !canManageRoles ? "Needs settings.manage_roles" : undefined}
                              onClick={() =>
                                void runRoleChange(
                                  () => toggleRolePermission(selectedRoleKey, perm.key),
                                  `${perm.label} ${isGranted ? "blocked" : "allowed"} for ${roleDisplayName(selectedRoleKey)}`
                                )
                              }
                              className={`disabled:opacity-50 disabled:cursor-not-allowed relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                                isGranted ? "bg-[#0D7A5F]" : "bg-slate-300"
                              }`}
                              aria-label={`Toggle ${perm.label}`}
                            >
                              <span
                                className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                                  isGranted ? "translate-x-5" : "translate-x-0"
                                }`}
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* CREATE / EDIT USER DRAWER */}
      <SideDrawer
        isOpen={showAddUserModal}
        onClose={() => setShowAddUserModal(false)}
        title={
          <div className="flex items-center gap-2">
            <User className="w-4 h-4 text-[#0D7A5F]" />
            <span>{editingUser ? `Edit User: @${editingUser.username}` : "Create New ERP User Account"}</span>
          </div>
        }
        subtitle="Configure login username, assigned role, and initial account status"
        width="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowAddUserModal(false)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="user-form"
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold shadow-xs transition"
            >
              {editingUser ? "Save Changes" : "Create User Account"}
            </button>
          </div>
        }
      >
        <form id="user-form" ref={userFormRef} onSubmit={handleSaveUser} noValidate className="space-y-4 text-xs">
          {userFormError && (
            <div role="alert" className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-lg flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{userFormError}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <FormField
              label="Full Name (Optional / Blank)"
              labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
              error={formNameError}
              showError={showUserError("name", formNameError)}
            >
              {({ invalid }) => (
                <input
                  type="text"
                  placeholder="e.g. Asad Mehmood (or leave blank)"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  onBlur={() => touchUserField("name")}
                  className={cn(
                    "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                    invalid && INVALID_FIELD_CLS
                  )}
                />
              )}
            </FormField>

            <FormField
              label="Username (Login)"
              required
              labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
              error={formUsernameError}
              showError={showUserError("username", formUsernameError)}
            >
              {({ invalid }) => (
                <input
                  type="text"
                  placeholder="e.g. asad.ops"
                  value={formUsername}
                  onChange={(e) => setFormUsername(e.target.value)}
                  onBlur={() => touchUserField("username")}
                  className={cn(
                    "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                    invalid && INVALID_FIELD_CLS
                  )}
                />
              )}
            </FormField>
          </div>

          <PasswordField
            id="user-form-password"
            label={editingUser ? "New Password (leave blank to keep current)" : "Temporary Password"}
            required={!editingUser}
            optional={Boolean(editingUser)}
            policy="web"
            placeholder="10+ characters with upper, lower, number, symbol"
            value={formPassword}
            onChange={setFormPassword}
            submitAttempted={userFormSubmitAttempted}
            hint={
              <p className="text-[10px] text-[#71717A] mt-1">Changing a password signs the user out of any other browser immediately.</p>
            }
          />

          <div className="grid grid-cols-2 gap-3">
            <FormField
              label="Official Email"
              required
              labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
              error={formEmailError}
              showError={showUserError("email", formEmailError)}
            >
              {({ invalid }) => (
                <input
                  type="email"
                  placeholder="asad@company.com"
                  value={formEmail}
                  onChange={(e) => setFormEmail(e.target.value)}
                  onBlur={() => touchUserField("email")}
                  className={cn(
                    "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                    invalid && INVALID_FIELD_CLS
                  )}
                />
              )}
            </FormField>

            <FormField
              label="Phone (synced to HR)"
              labelClassName="block text-[11px] font-mono text-[#71717A] mb-1"
              error={formPhoneError}
              showError={showUserError("phone", formPhoneError)}
            >
              {({ invalid }) => (
                <input
                  type="tel"
                  placeholder="03001234567"
                  value={formPhone}
                  onChange={(e) => setFormPhone(e.target.value)}
                  onBlur={() => touchUserField("phone")}
                  className={cn(
                    "w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none",
                    invalid && INVALID_FIELD_CLS
                  )}
                />
              )}
            </FormField>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">Assigned Role *</label>
              <SearchableSelect
                value={formRole}
                disabled={Boolean(editingUser && editingUser.id === activeUser.id)}
                onChange={(val) => setFormRole(val as any)}
                placeholder="Select Role"
                searchPlaceholder="Search role..."
                options={assignableRoles.map((p) => ({
                  value: p.role,
                  label: roleDisplayName(p.role, p.name),
                  subLabel: p.role,
                }))}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">Job Designation</label>
              <input
                type="text"
                placeholder="e.g. Operations Coordinator"
                value={formDesignation}
                onChange={(e) => setFormDesignation(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">Department</label>
              <input
                type="text"
                placeholder="e.g. Customer Care & Dispatch"
                value={formDepartment}
                onChange={(e) => setFormDepartment(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-mono text-[#71717A] mb-1">Account Access Status *</label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setFormStatus("active")}
                disabled={Boolean(editingUser && editingUser.id === activeUser.id)}
                title={editingUser && editingUser.id === activeUser.id ? "You cannot change your own account status" : undefined}
                className={`p-2.5 rounded-lg border text-left flex items-center gap-2 transition ${
                  formStatus === "active"
                    ? "bg-emerald-50 border-emerald-500 text-emerald-800"
                    : "bg-white border-[#D4D4D8] text-[#71717A]"
                }`}
              >
                <Unlock className="w-4 h-4 text-emerald-600" />
                <div>
                  <div className="font-bold text-xs">Active</div>
                  <div className="text-[10px]">Normal system login</div>
                </div>
              </button>

              <button
                type="button"
                onClick={() => setFormStatus("suspended")}
                disabled={Boolean(editingUser && editingUser.id === activeUser.id)}
                title={editingUser && editingUser.id === activeUser.id ? "You cannot change your own account status" : undefined}
                className={`p-2.5 rounded-lg border text-left flex items-center gap-2 transition ${
                  formStatus === "suspended"
                    ? "bg-rose-50 border-rose-500 text-rose-800"
                    : "bg-white border-[#D4D4D8] text-[#71717A]"
                }`}
              >
                <Lock className="w-4 h-4 text-rose-600" />
                <div>
                  <div className="font-bold text-xs">Suspended</div>
                  <div className="text-[10px]">All access revoked</div>
                </div>
              </button>
            </div>
          </div>
        </form>
      </SideDrawer>

      {/* CREATE NEW ROLE DRAWER */}
      <SideDrawer
        isOpen={showCreateRoleModal}
        onClose={() => setShowCreateRoleModal(false)}
        title={
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-[#0D7A5F]" />
            <span>Create New User Role</span>
          </div>
        }
        subtitle="Define custom role identifier, title, department, and clone initial permissions"
        width="max-w-lg"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setShowCreateRoleModal(false)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="create-role-form"
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold shadow-xs transition"
            >
              Create & Configure Role
            </button>
          </div>
        }
      >
        <form id="create-role-form" noValidate onSubmit={handleCreateRoleSubmit} className="space-y-4 text-xs">
          {roleFormError && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-800" role="alert">
              {roleFormError}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Role Key (Identifier) *
              </label>
              <input
                type="text"
                placeholder="e.g. workshop_lead"
                value={newRoleKey}
                onChange={(e) => setNewRoleKey(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] font-mono focus:ring-1 focus:ring-[#0D7A5F] outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">
                Role Display Name *
              </label>
              <input
                type="text"
                placeholder="e.g. Workshop Lead Supervisor"
                value={newRoleName}
                onChange={(e) => setNewRoleName(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">Default Designation</label>
              <input
                type="text"
                placeholder="e.g. Lead Technical Supervisor"
                value={newRoleDesignation}
                onChange={(e) => setNewRoleDesignation(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] font-mono text-[#71717A] mb-1">Department</label>
              <input
                type="text"
                placeholder="e.g. Technical Services"
                value={newRoleDepartment}
                onChange={(e) => setNewRoleDepartment(e.target.value)}
                className="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-1.5 text-xs text-[#18181B] outline-none"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-mono text-[#71717A] mb-1">
              Clone Initial Permissions From Template *
            </label>
            <SearchableSelect
              value={cloneFromRole}
              onChange={setCloneFromRole}
              placeholder="Select template role..."
              searchPlaceholder="Search role template..."
              options={availablePersonas.map((p) => ({
                value: p.role,
                label: `Clone from: ${roleDisplayName(p.role, p.name)} (${p.role})`,
                subLabel: p.role,
              }))}
            />
            <p className="text-[10px] text-[#71717A] mt-1">
              You can fine-tune every individual sub-part toggle immediately after creation.
            </p>
          </div>

          <div>
            <label className="block text-[11px] font-mono text-[#71717A] mb-1">Description</label>
            <textarea
              rows={2}
              placeholder="e.g. Manages physical appliance repairs and workshop stock consumption"
              value={newRoleDesc}
              onChange={(e) => setNewRoleDesc(e.target.value)}
              className="w-full bg-white border border-[#D4D4D8] rounded-lg p-2.5 text-xs text-[#18181B] outline-none"
            />
          </div>
        </form>
      </SideDrawer>

      {/* QUICK RESET PASSWORD DRAWER */}
      <SideDrawer
        isOpen={Boolean(resetPasswordUser)}
        onClose={() => setResetPasswordUser(null)}
        title={
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-amber-600" />
            <span>Reset Password: @{resetPasswordUser?.username}</span>
          </div>
        }
        subtitle={`Generate or enter a new secure password for this user account (${resetPasswordUser?.email || "No email"})`}
        width="max-w-md"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setResetPasswordUser(null)}
              className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="reset-password-form"
              disabled={resetSubmitting || !passwordSatisfiesPolicy("web", resetPasswordValue)}
              className="px-5 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-xs font-bold shadow-xs transition disabled:opacity-50"
            >
              {resetSubmitting ? "Updating…" : "Apply New Password"}
            </button>
          </div>
        }
      >
        {resetPasswordUser && (
          <form id="reset-password-form" onSubmit={handlePerformResetPassword} noValidate className="space-y-4 text-xs">
            <div className="p-3 bg-amber-50 rounded-lg border border-amber-200 text-amber-900 space-y-1">
              <div className="font-bold flex items-center justify-between">
                <span>Account: @{resetPasswordUser.username}</span>
                <span className="font-mono text-[10px] uppercase px-1.5 py-0.5 rounded bg-amber-200 font-bold">
                  {resetPasswordUser.role}
                </span>
              </div>
              <p className="text-[11px] text-amber-700">
                Updating this password will invalidate all active web sessions for this account immediately.
              </p>
            </div>

            <PasswordField
              id="reset-password-input"
              label="New Password"
              required
              policy="web"
              value={resetPasswordValue}
              onChange={setResetPasswordValue}
              visible={resetShowPassword}
              onVisibleChange={setResetShowPassword}
              inputClassName="w-full bg-white border border-[#D4D4D8] rounded-lg px-3 py-2 text-xs font-mono text-[#18181B] focus:ring-1 focus:ring-[#0D7A5F] focus:border-[#0D7A5F] outline-none"
              headerAction={
                <button
                  type="button"
                  onClick={() => {
                    const generated = generateCompliantPassword();
                    setResetPasswordValue(generated);
                    setResetShowPassword(true);
                  }}
                  className="text-[11px] font-semibold text-[#0D7A5F] hover:underline inline-flex items-center gap-1"
                >
                  <Sparkles className="w-3 h-3 text-[#0D7A5F]" />
                  <span>Generate Strong Password</span>
                </button>
              }
              trailingAction={
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(resetPasswordValue);
                    setResetCopied(true);
                    setTimeout(() => setResetCopied(false), 2000);
                  }}
                  className="p-1 text-[#71717A] hover:text-[#18181B] hover:bg-slate-100 rounded"
                  title="Copy Password to Clipboard"
                >
                  {resetCopied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              }
            />
          </form>
        )}
      </SideDrawer>
      {/* PER-USER PERMISSION OVERRIDES */}
      <SideDrawer
        isOpen={Boolean(overrideUser)}
        onClose={() => setOverrideUser(null)}
        title={
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4 text-[#0D7A5F]" />
            <span>Permission overrides: @{overrideUser?.username}</span>
          </div>
        }
        subtitle={
          overrideUser
            ? `Role: ${roleDisplayName(overrideUser.role)}. "Role default" follows the role; Allow/Deny applies to this user only.`
            : ""
        }
        width="max-w-2xl"
        footer={
          <div className="flex items-center justify-between gap-2 w-full">
            <button
              type="button"
              onClick={() => setOverrideDraft({})}
              className="px-3 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
            >
              Clear all overrides
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setOverrideUser(null)}
                className="px-4 py-2 rounded-lg border border-[#D4D4D8] text-xs text-[#71717A] hover:bg-[#F4F4F5]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingOverrides || overrideUser?.role === "admin"}
                onClick={() => void saveOverrides()}
                className="px-4 py-2 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-xs font-semibold text-white disabled:opacity-50"
              >
                {savingOverrides ? "Saving..." : "Save overrides"}
              </button>
            </div>
          </div>
        }
      >
        {overrideUser && (
          <div className="space-y-4 text-xs">
            {overrideUser.role === "admin" && (
              <p className="p-2 rounded bg-purple-50 border border-purple-200 text-purple-900">
                Administrators always have every permission; overrides do not apply.
              </p>
            )}
            {PERMISSION_GROUPS.map((group) => (
              <div key={group.id} className="border border-[#E4E4E7] rounded-lg overflow-hidden">
                <div className="px-3 py-2 bg-[#FAFAFA] font-bold text-[#18181B]">{group.name}</div>
                <div className="divide-y divide-[#F4F4F5]">
                  {group.permissions.map((perm) => {
                    const roleValue = Boolean(rolePermissions[overrideUser.role]?.[perm.key]) || overrideUser.role === "admin";
                    const value = overrideDraft[perm.key];
                    const setValue = (next: boolean | undefined) =>
                      setOverrideDraft((current) => {
                        const copy = { ...current };
                        if (next === undefined) delete copy[perm.key];
                        else copy[perm.key] = next;
                        return copy;
                      });
                    return (
                      <div key={perm.key} className="px-3 py-2 flex items-center justify-between gap-3">
                        <div>
                          <div className="font-semibold text-[#18181B]">{perm.label}</div>
                          <div className="text-[10px] font-mono text-[#A1A1AA]">
                            {perm.key} · role: {roleValue ? "allowed" : "blocked"}
                          </div>
                        </div>
                        <select
                          value={value === undefined ? "" : value ? "allow" : "deny"}
                          onChange={(e) => setValue(e.target.value === "" ? undefined : e.target.value === "allow")}
                          className={`h-7 px-2 rounded border text-[11px] ${
                            value === undefined
                              ? "border-[#D4D4D8] bg-white"
                              : value
                                ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                                : "border-rose-300 bg-rose-50 text-rose-800"
                          }`}
                        >
                          <option value="">Role default</option>
                          <option value="allow">Allow</option>
                          <option value="deny">Deny</option>
                        </select>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </SideDrawer>
    </div>
  );
}
