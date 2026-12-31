"use client";

import React, { useEffect, useMemo, useState } from "react";
import { Users, UserPlus, Trash2, Crown, ClipboardList, BadgeCheck, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useRole } from "@/contexts/RoleContext";
import { askConfirm, askText } from "@/lib/dialog";

export interface ProjectTeamMember {
  id: string;
  employeeId: string;
  projectRole: string;
  employee?: { name: string; designation?: string | null } | null;
}

interface StaffOption {
  id: string;
  name: string;
  designation?: string;
}

interface ProjectTeamTabProps {
  projectId: string;
  managerId?: string | null;
  supervisorId?: string | null;
  assistantManagerId?: string | null;
  teamMembers: ProjectTeamMember[];
  /** Fallback staff list (technicians already loaded by the page) if the HRM employee list is unavailable. */
  fallbackEmployees: StaffOption[];
  onRefresh: () => void;
  showToast: (msg: string, type: "success" | "error" | "info") => void;
}

const PROJECT_ROLES = [
  { value: "pm", label: "Project Manager" },
  { value: "assistant_manager", label: "Assistant Manager" },
  { value: "supervisor", label: "Supervisor" },
  { value: "engineer", label: "Draftsman / Project Engineer" },
  { value: "foreman", label: "Foreman" },
  { value: "technician", label: "Technician" },
  { value: "member", label: "Member" },
];

const roleLabel = (value: string) =>
  PROJECT_ROLES.find((r) => r.value === value)?.label || value;

// Team allocation draft (module 04): AM proposes these roles, PM approves.
// PM/AM seats are appointed by a manager and never travel in the draft.
const ALLOCATION_ROLES = PROJECT_ROLES.filter((r) =>
  ["supervisor", "engineer", "foreman", "technician", "member"].includes(r.value)
);
interface AllocationMember { employeeId: string; projectRole: string; name?: string }
interface TeamAllocation {
  id: string; status: string; submittedBy?: string | null; approvedBy?: string | null;
  members: AllocationMember[];
  decision?: { status: string; by?: string; at?: string; reason?: string | null } | null;
}

const selectCls =
  "h-9 px-2 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B]";
const btnPrimary =
  "h-9 px-3 rounded-lg bg-[#0D7A5F] hover:bg-[#0A624C] text-white text-sm font-semibold inline-flex items-center gap-1.5 transition shadow-xs disabled:opacity-50";

export default function ProjectTeamTab({
  projectId,
  managerId,
  supervisorId,
  assistantManagerId,
  teamMembers: allTeamMembers,
  fallbackEmployees,
  onRefresh,
  showToast,
}: ProjectTeamTabProps) {
  // The list view sends short member rows without ids; wait for the full ones.
  const teamMembers = useMemo(() => allTeamMembers.filter((m) => m.employeeId), [allTeamMembers]);
  const { hasPermission, activeUser } = useRole();
  const canAssign = hasPermission("projects.assign_team") || hasPermission("projects.manage");
  const empId = activeUser?.linkedEmployee?.id;
  const isPm = !!empId && empId === managerId;
  const isAm = !!empId && empId === assistantManagerId;
  const canEditTeam = canAssign || isPm || isAm;
  // Direct roster edits: PM / manager only. AM allocates through the
  // draft below and the PM approves it (server enforces the same rule).
  const canDirectEdit = canAssign || isPm;
  const roleOptions = canAssign ? PROJECT_ROLES : PROJECT_ROLES.filter((r) => !["pm", "assistant_manager"].includes(r.value));

  const [employees, setEmployees] = useState<StaffOption[]>([]);
  const [pmSelection, setPmSelection] = useState<string>(managerId || "");
  const [newMemberId, setNewMemberId] = useState("");
  const [newMemberRole, setNewMemberRole] = useState("member");
  const [busy, setBusy] = useState(false);
  const [staffSearch, setStaffSearch] = useState("");
  const [allocation, setAllocation] = useState<TeamAllocation | null>(null);
  const [allocLoaded, setAllocLoaded] = useState(false);
  const [draftMembers, setDraftMembers] = useState<AllocationMember[]>([]);
  const [draftPickId, setDraftPickId] = useState("");
  const [draftPickRole, setDraftPickRole] = useState("member");
  const [draftTouched, setDraftTouched] = useState(false);
  const [allocWarnings, setAllocWarnings] = useState<string[]>([]);

  // Keep the PM select in sync when switching projects
  useEffect(() => {
    setPmSelection(managerId || "");
  }, [managerId, projectId]);

  // Load the full employee list (same source the HRM pages use); fall back to the page's technicians.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // PM/AM usually lack hrm.view_employees; calling anyway logged a
      // 403 on every Team tab open (QA D9). Fallback list covers them.
      if (!hasPermission("hrm.view_employees")) {
        if (!cancelled) setEmployees(fallbackEmployees);
        return;
      }
      try {
        const res = await fetch("/api/hrm/employees");
        if (!res.ok) throw new Error("hrm employees unavailable");
        const data = await res.json();
        const list = Array.isArray(data) ? data : data?.employees;
        if (Array.isArray(list) && list.length > 0) {
          if (!cancelled) {
            setEmployees(
              list
                .filter((e: any) => e && e.id && e.active !== false && !["inactive", "left", "terminated", "resigned"].includes(String(e.status || "").toLowerCase()))
                .map((e: any) => ({
                  id: e.id,
                  name: e.name || "Unnamed",
                  designation: e.designation || e.role || undefined,
                }))
            );
          }
          return;
        }
        throw new Error("empty");
      } catch {
        if (!cancelled) setEmployees(fallbackEmployees);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const loadAllocation = React.useCallback(async () => {
    try {
      const res = await fetch("/api/projects", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "team_allocation_state", projectId }),
      });
      if (!res.ok) { setAllocLoaded(true); return; }
      const data = await res.json().catch(() => ({}));
      const alloc: TeamAllocation | null = data?.allocation || null;
      setAllocation(alloc);
      if (alloc && ["draft", "pending_approval", "rejected"].includes(alloc.status) && alloc.members?.length) {
        setDraftMembers(alloc.members);
      } else {
        // No draft waiting: the effect below starts one from the live team.
        setDraftTouched(false);
        setDraftMembers([]);
      }
    } catch { /* panel stays hidden for viewers without rights */ }
    setAllocLoaded(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);
  useEffect(() => { loadAllocation(); }, [loadAllocation]);

  // Start a fresh draft from the live team (minus the PM and AM seats). The team arrives after
  // the first render, so follow it until someone edits the draft.
  const hasStoredDraft = Boolean(
    allocation && ["draft", "pending_approval", "rejected"].includes(allocation.status) && allocation.members?.length
  );
  useEffect(() => {
    if (!allocLoaded || hasStoredDraft || draftTouched) return;
    setDraftMembers(
      teamMembers
        .filter((m) => m.employeeId && m.projectRole && !["pm", "assistant_manager"].includes(m.projectRole))
        .map((m) => ({ employeeId: m.employeeId, projectRole: m.projectRole, name: m.employee?.name }))
    );
  }, [allocLoaded, hasStoredDraft, draftTouched, teamMembers]);
  const editDraft = (next: AllocationMember[]) => {
    setDraftTouched(true);
    setDraftMembers(next);
  };
  // A manager edits the live team directly; they only need the draft when one is waiting.
  const showDraft = canEditTeam && allocLoaded && (!canDirectEdit || hasStoredDraft);

  const staffOptions = useMemo(() => {
    // Merge in any team members / PM not present in the loaded list so names always resolve
    const map = new Map<string, StaffOption>();
    employees.forEach((e) => map.set(e.id, e));
    fallbackEmployees.forEach((e) => {
      if (!map.has(e.id)) map.set(e.id, e);
    });
    teamMembers.forEach((m) => {
      if (!map.has(m.employeeId)) {
        map.set(m.employeeId, {
          id: m.employeeId,
          name: m.employee?.name || m.employeeId,
          designation: m.employee?.designation || undefined,
        });
      }
    });
    if (managerId && !map.has(managerId)) {
      const pmMember = teamMembers.find((m) => m.employeeId === managerId);
      map.set(managerId, {
        id: managerId,
        name: pmMember?.employee?.name || managerId,
        designation: pmMember?.employee?.designation || undefined,
      });
    }
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [employees, fallbackEmployees, teamMembers, managerId]);

  const staffName = (id: string) =>
    staffOptions.find((s) => s.id === id)?.name ||
    teamMembers.find((m) => m.employeeId === id)?.employee?.name ||
    id;

  async function postAction(action: string, extra: Record<string, any>, successMsg: string): Promise<boolean> {
    if (busy) return false;
    try {
      setBusy(true);
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Action failed");
      }
      showToast(successMsg, "success");
      onRefresh();
      return true;
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function allocAction(action: string, extra: Record<string, any>, successMsg: string) {
    if (busy) return;
    try {
      setBusy(true);
      const res = await fetch("/api/projects", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Action failed");
      setAllocWarnings(Array.isArray(data?.warnings) ? data.warnings : []);
      showToast(successMsg, "success");
      await loadAllocation();
      onRefresh();
    } catch (e: any) {
      showToast(e.message || "Action failed", "error");
    } finally {
      setBusy(false);
    }
  }

  const handleAssignPm = async () => {
    if (!pmSelection) {
      showToast("Select a Project Manager first.", "error");
      return;
    }
    if (managerId && managerId !== pmSelection &&
        !(await askConfirm(`Replace current PM ${staffName(managerId)} with ${staffName(pmSelection)}? PM approvals move to the new PM.`, { confirmLabel: "Replace manager" }))) return;
    postAction("assign_pm", { managerId: pmSelection }, "Project Manager assigned.");
  };
  const visibleStaff = staffSearch.trim()
    ? staffOptions.filter((s) => s.name.toLowerCase().includes(staffSearch.trim().toLowerCase()))
    : staffOptions;

  const handleAddMember = async () => {
    if (!newMemberId) {
      showToast("Select an employee to add to the team.", "error");
      return;
    }
    const holder = newMemberRole === "pm" ? managerId : newMemberRole === "supervisor" ? supervisorId : newMemberRole === "assistant_manager" ? assistantManagerId : null;
    if (holder && holder !== newMemberId &&
        !(await askConfirm(`${staffName(holder)} currently holds the ${roleLabel(newMemberRole)} role; assigning ${staffName(newMemberId)} replaces them (single holder, flow role updated). Continue?`, { confirmLabel: "Replace" }))) return;
    const ok = await postAction(
      "set_team_member",
      { employeeId: newMemberId, projectRole: newMemberRole },
      "Team member saved."
    );
    if (ok) setNewMemberId("");
  };

  return (
    <div className="bg-white rounded-xl border border-[#E4E4E7] shadow-xs overflow-hidden">
      <div className="p-4 bg-[#FAFAFA] border-b border-[#E4E4E7]">
        <h3 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
          <Users className="w-4 h-4 text-[#0D7A5F]" />
          Project team
        </h3>
        <p className="text-sm text-[#71717A] mt-0.5">
          {canDirectEdit
            ? "Changes here apply at once."
            : "The Assistant Manager proposes the site team below. It applies once the Project Manager approves it."}
        </p>
      </div>

      <div className="p-4 space-y-5">
        <input value={staffSearch} onChange={(e) => setStaffSearch(e.target.value)} placeholder="Search staff…" aria-label="Search staff" className="h-9 px-3 text-sm bg-white border border-[#D4D4D8] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0D7A5F] text-[#18181B] w-full sm:w-64 max-w-full" />
        {/* Project Manager */}
        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
          <div className="flex-1 min-w-0">
            <label className="text-[11px] font-bold text-[#71717A] block mb-1">
              Project Manager
            </label>
            <select
              value={pmSelection}
              onChange={(e) => setPmSelection(e.target.value)}
              disabled={!canAssign}
              className={cn(selectCls, "w-full")}
            >
              <option value="">— Select Project Manager —</option>
              {visibleStaff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.designation ? ` (${s.designation})` : ""}
                </option>
              ))}
            </select>
          </div>
          {canAssign && (
            <button type="button" onClick={handleAssignPm} disabled={busy || !pmSelection || pmSelection === managerId} className={cn(btnPrimary, "shrink-0")}>
              <Crown className="w-3.5 h-3.5" />
              Change PM
            </button>
          )}
        </div>

        {/* Team list */}
        <div>
          <h4 className="text-sm font-semibold text-[#18181B] mb-2">
            Team members ({teamMembers.length})
          </h4>
          {teamMembers.length === 0 ? (
            <p className="text-xs text-[#71717A] italic">
              {canEditTeam
                ? "No team members assigned yet. Add members below."
                : "No team members assigned yet. Adding members needs assign-team permission or PM/AM identity."}
            </p>
          ) : (
            <div className="divide-y divide-[#E4E4E7] border border-[#E4E4E7] rounded-lg overflow-hidden">
              {teamMembers.map((member) => (
                <div
                  key={member.id || member.employeeId}
                  className="flex flex-col sm:flex-row sm:items-center gap-2 px-3 py-2.5 bg-white"
                >
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold text-[#18181B] flex items-center gap-2">
                      <span className="truncate min-w-0">
                        {member.employee?.name || staffName(member.employeeId)}
                      </span>
                      {member.employeeId === managerId && (
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 uppercase shrink-0">PM</span>
                      )}
                      {member.employeeId === supervisorId && (
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-teal-100 text-teal-800 uppercase shrink-0">Supervisor</span>
                      )}
                      {member.employeeId === assistantManagerId && (
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded-full bg-blue-100 text-blue-800 uppercase shrink-0">Asst Mgr</span>
                      )}
                    </p>
                    <p className="text-[11px] text-[#71717A] break-words">
                      {member.employee?.designation || staffOptions.find((s) => s.id === member.employeeId)?.designation || ""}
                    </p>
                  </div>
                  <select
                    value={member.projectRole}
                    disabled={!canDirectEdit || busy || (!canAssign && [managerId, assistantManagerId].includes(member.employeeId))}
                    onChange={async (e) => {
                      const next = e.target.value;
                      const holder = next === "pm" ? managerId : next === "supervisor" ? supervisorId : next === "assistant_manager" ? assistantManagerId : null;
                      if (holder && holder !== member.employeeId &&
                          !(await askConfirm(`${staffName(holder)} currently holds ${roleLabel(next)}; this replaces them and updates the flow role. Continue?`, { confirmLabel: "Replace" }))) return;
                      if (next === "member" && [managerId, supervisorId, assistantManagerId].includes(member.employeeId) &&
                          !(await askConfirm("Demoting this member clears their flow leadership role (PM/Supervisor/AM). Continue?", { confirmLabel: "Change role", danger: true }))) return;
                      postAction(
                        "set_team_member",
                        { employeeId: member.employeeId, projectRole: next },
                        `Role updated to ${roleLabel(next)}.`
                      );
                    }}
                    className={cn(selectCls, "w-full sm:w-auto max-w-full shrink-0")}
                  >
                    {!PROJECT_ROLES.some((r) => r.value === member.projectRole) && (
                      <option value={member.projectRole}>{member.projectRole} (legacy)</option>
                    )}
                    {roleOptions.map((r) => (
                      <option key={r.value} value={r.value}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                  {canDirectEdit && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        if (member.employeeId === managerId) {
                          showToast("Assign a different Project Manager before removing the current PM.", "error");
                          return;
                        }
                        const clears = member.employeeId === supervisorId ? " This also clears the flow Supervisor role." : member.employeeId === assistantManagerId ? " This also clears the Assistant Manager role." : "";
                        if (!(await askConfirm(`Remove ${member.employee?.name || staffName(member.employeeId)} from the team?${clears}`, { confirmLabel: "Remove", danger: true }))) return;
                        postAction(
                          "remove_team_member",
                          { employeeId: member.employeeId },
                          "Team member removed."
                        );
                      }}
                      className="h-9 w-9 shrink-0 flex items-center justify-center hover:bg-rose-50 rounded-lg text-[#71717A] hover:text-rose-600 transition disabled:opacity-50"
                      title="Remove from team"
                      aria-label="Remove from team"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Add member (direct — PM/manager; AM uses the allocation draft) */}
        {canDirectEdit && (
          <div id="project-team-create" className="flex flex-col sm:flex-row sm:items-end gap-3 pt-1 border-t border-dashed border-[#E4E4E7] scroll-mt-24">
            <div className="flex-1 min-w-0">
              <label className="text-[11px] font-bold text-[#71717A] block mb-1">
                Add Team Member
              </label>
              <select
                value={newMemberId}
                onChange={(e) => setNewMemberId(e.target.value)}
                className={cn(selectCls, "w-full")}
              >
                <option value="">— Select employee —</option>
                {visibleStaff.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.designation ? ` (${s.designation})` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div className="w-full sm:w-auto">
              <label className="text-[11px] font-bold text-[#71717A] block mb-1">
                Project Role
              </label>
              <select
                value={newMemberRole}
                onChange={(e) => setNewMemberRole(e.target.value)}
                className={cn(selectCls, "w-full sm:w-auto max-w-full")}
              >
                {roleOptions.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" onClick={handleAddMember} disabled={busy} className={cn(btnPrimary, "shrink-0")}>
              <UserPlus className="w-3.5 h-3.5" />
              Add Member
            </button>
          </div>
        )}
        {/* Team allocation draft -> PM approval (module 04) */}
        {showDraft && (
          <div className="pt-3 border-t border-dashed border-[#E4E4E7] space-y-3">
            <h4 className="text-sm font-semibold text-[#18181B] flex items-center gap-2">
              <ClipboardList className="w-4 h-4 text-[#0D7A5F]" /> Proposed team
              {allocation && (
                <span className={cn("text-[11px] font-bold px-2 py-0.5 rounded-full border capitalize",
                  allocation.status === "approved" ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                  : allocation.status === "rejected" ? "bg-red-50 text-red-700 border-red-200"
                  : "bg-amber-50 text-amber-700 border-amber-200")}>
                  {allocation.status.replace(/_/g, " ")}
                </span>
              )}
            </h4>
            {allocation?.status === "pending_approval" && (
              <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
                Submitted{allocation.submittedBy ? ` by ${allocation.submittedBy}` : ""} — waiting for the Project Manager to approve or reject with a reason. The live team above does not change until approval.
              </p>
            )}
            {allocation?.status === "rejected" && (
              <p className="text-xs font-semibold text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2">
                Rejected{allocation.decision?.by ? ` by ${allocation.decision.by}` : ""}{allocation.decision?.reason ? `: ${allocation.decision.reason}` : ""} — fix the draft and submit again.
              </p>
            )}
            {allocation?.status === "approved" && (
              <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-2">
                Last allocation approved{allocation.approvedBy ? ` by ${allocation.approvedBy}` : ""} and applied to the team above. Editing below starts a new draft for PM approval.
              </p>
            )}
            {allocWarnings.length > 0 && (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 space-y-0.5">
                {allocWarnings.map((w, i) => <p key={i}>Overlap: {w}</p>)}
              </div>
            )}
            {draftMembers.length === 0 ? (
              <p className="text-xs text-[#71717A] italic">Draft is empty — add the supervisor, draftsman and team members below.</p>
            ) : (
              <div className="divide-y divide-[#E4E4E7] border border-[#E4E4E7] rounded-lg overflow-hidden">
                {draftMembers.map((m) => (
                  <div key={m.employeeId} className="flex flex-col sm:flex-row sm:items-center gap-2 px-3 py-2 bg-white">
                    <span className="flex-1 min-w-0 text-xs font-bold text-[#18181B] truncate">{m.name || staffName(m.employeeId)}</span>
                    <select
                      value={m.projectRole}
                      disabled={busy}
                      onChange={(e) => editDraft(draftMembers.map((x) => x.employeeId === m.employeeId ? { ...x, projectRole: e.target.value } : x))}
                      className={cn(selectCls, "w-full sm:w-auto max-w-full shrink-0")}
                      aria-label={`Draft role for ${m.name || staffName(m.employeeId)}`}
                    >
                      {ALLOCATION_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                    </select>
                    <button type="button" disabled={busy} aria-label="Remove from draft" title="Remove from draft"
                      onClick={() => editDraft(draftMembers.filter((x) => x.employeeId !== m.employeeId))}
                      className="h-9 w-9 shrink-0 flex items-center justify-center hover:bg-rose-50 rounded-lg text-[#71717A] hover:text-rose-600 transition disabled:opacity-50">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-col sm:flex-row sm:items-end gap-3">
              <div className="flex-1 min-w-0">
                <label className="text-[11px] font-bold text-[#71717A] block mb-1">Add to draft</label>
                <select value={draftPickId} onChange={(e) => setDraftPickId(e.target.value)} className={cn(selectCls, "w-full")}>
                  <option value="">— Select employee —</option>
                  {visibleStaff.filter((s) => s.id !== managerId && s.id !== assistantManagerId && !draftMembers.some((m) => m.employeeId === s.id)).map((s) => (
                    <option key={s.id} value={s.id}>{s.name}{s.designation ? ` (${s.designation})` : ""}</option>
                  ))}
                </select>
              </div>
              <div className="w-full sm:w-auto">
                <label className="text-[11px] font-bold text-[#71717A] block mb-1">Draft role</label>
                <select value={draftPickRole} onChange={(e) => setDraftPickRole(e.target.value)} className={cn(selectCls, "w-full sm:w-auto max-w-full")}>
                  {ALLOCATION_ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
              </div>
              <button type="button" disabled={busy || !draftPickId} className={cn(btnPrimary, "shrink-0")}
                onClick={() => {
                  editDraft([...draftMembers, { employeeId: draftPickId, projectRole: draftPickRole, name: staffName(draftPickId) }]);
                  setDraftPickId("");
                }}>
                <UserPlus className="w-3.5 h-3.5" /> Add to draft
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || draftMembers.length === 0} className={btnPrimary}
                onClick={() => allocAction("save_team_allocation", { members: draftMembers }, "Team allocation draft saved.")}>
                Save draft
              </button>
              <button type="button" disabled={busy || draftMembers.length === 0} className={btnPrimary}
                onClick={() => allocAction("save_team_allocation", { members: draftMembers, submit: true }, "Team allocation submitted for PM approval.")}>
                Submit for PM approval
              </button>
              {(isPm || canAssign) && allocation?.status === "pending_approval" && (
                <>
                  <button type="button" disabled={busy} className={btnPrimary}
                    onClick={() => allocAction("approve_team_allocation", {}, "Team allocation approved and applied.")}>
                    <BadgeCheck className="w-3.5 h-3.5" /> Approve team ({isPm ? "PM" : "Manager"})
                  </button>
                  <button type="button" disabled={busy}
                    className="h-8 px-3 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-700 text-xs font-bold inline-flex items-center gap-1.5 transition disabled:opacity-50"
                    onClick={async () => {
                      const reason = (await askText("Why is this team plan being rejected?", { confirmLabel: "Reject", danger: true, required: true }));
                      if (!reason?.trim()) return;
                      allocAction("reject_team_allocation", { reason: reason.trim() }, "Team allocation rejected back to the AM.");
                    }}>
                    <X className="w-3.5 h-3.5" /> Reject team
                  </button>
                </>
              )}
            </div>
            <p className="text-xs text-[#71717A]">
              Include one supervisor and at least one team member. When approved, this replaces the site team above.
            </p>
          </div>
        )}
        {!canEditTeam && (
          <p className="text-xs text-[#A1A1AA] italic flex items-center gap-1.5">
            <Users className="w-3.5 h-3.5" /> You can view the team but need the
            &quot;Assign Project Team&quot; permission (or be PM/AM) to change it.
          </p>
        )}
      </div>
    </div>
  );
}
