import bcrypt from "bcryptjs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { publicErpUser, validateErpPassword } from "@/lib/auth/webAuth";
import { effectiveMapForUser, isAssignableWebRole, keysBeyondActor, sanitizePermissionMap } from "@/lib/auth/roleStore";
import { logAdminChange, requireUserAdmin } from "@/lib/auth/userAdminGate";
import { HrmService } from "@/lib/services/HrmService";
import { LINKED_EMPLOYEE_SELECT, linkOrCreateEmployeeForUser } from "@/lib/hr/userEmployeeLink";
import {
  branchAccessResponse,
  branchExistsError,
  branchLabel,
  branchLabelMap,
  branchWhere,
  scopeFor,
  stampBranch,
  type BranchLabel,
} from "@/app/api/hrm/_branchScope";

type LinkedEmployee = { id: string; name: string; designation: string | null; department: string; status: string; active: boolean; reportingManager: { id: string; name: string; designation: string | null } | null } | null;
const withEmployee = (
  user: Parameters<typeof publicErpUser>[0] & {
    employee?: LinkedEmployee;
    branchId?: string | null;
    branchAccesses?: { branchId: string }[];
  },
  labels?: Map<string, BranchLabel>
) => ({
  ...publicErpUser(user),
  branchId: user.branchId ?? null,
  branch: labels ? branchLabel(labels, user.branchId) : null,
  branchAccessIds: (user.branchAccesses || []).map((a) => a.branchId),
  isSuperAdmin: user.role === "admin" && !user.branchId,
  linkedEmployee: user.employee
    ? { id: user.employee.id, name: user.employee.name, designation: user.employee.designation, department: user.employee.department, status: user.employee.status, active: user.employee.active }
    : null,
  reportingManager: user.employee?.reportingManager || null,
});

export async function GET(request: NextRequest) {
  const gate = await requireUserAdmin(request, ["settings.manage_users", "settings.manage_roles"]);
  if (gate.error) return gate.error;
  // Multi-branch: a Branch Admin (or any branch-locked user manager) only
  // ever lists their own branch's users; Super Admins are never listed to
  // them. A Super Admin follows the branch switcher (one branch or all).
  const scoped = await scopeFor(request, gate.ctx.auth.user);
  if (scoped.error) return scoped.error;
  const { scope } = scoped;
  const users = await prisma.erpUser.findMany({
    where: {
      AND: [
        branchWhere(scope),
        ...(scope.isSuperAdmin ? [] : [{ NOT: { role: "admin", branchId: null } }]),
      ],
    },
    orderBy: [{ status: "asc" }, { name: "asc" }],
    include: {
      employee: { select: LINKED_EMPLOYEE_SELECT },
      branchAccesses: { select: { branchId: true } },
    },
  });
  const labels = await branchLabelMap();
  return NextResponse.json(
    {
      users: users.map((u) => withEmployee(u, labels)),
      branchScope: { mode: scope.mode, branchId: scope.branchId, isSuperAdmin: scope.isSuperAdmin, isBranchAdmin: scope.isBranchAdmin },
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(request: NextRequest) {
  const gate = await requireUserAdmin(request, ["settings.manage_users"]);
  if (gate.error) return gate.error;
  const { ctx } = gate;
  const body = await request.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const username = String(body.username || "").trim().toLowerCase();
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const role = String(body.role || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim().slice(0, 30);
  if (phone && !/^[+\d][\d\s-]{6,29}$/.test(phone)) return NextResponse.json({ error: "Enter a valid phone number." }, { status: 400 });
  const permissionOverrides = sanitizePermissionMap(body.permissionOverrides);
  const passwordError = validateErpPassword(password);
  if (name.length > 0 && (name.length < 2 || name.length > 100)) return NextResponse.json({ error: "Full name must be between 2 and 100 characters if provided." }, { status: 400 });
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(username)) return NextResponse.json({ error: "Username must be 3–40 characters using letters, numbers, dot, dash, or underscore." }, { status: 400 });
  if (!/^\S+@\S+\.\S+$/.test(email)) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
  if (!(await isAssignableWebRole(role))) return NextResponse.json({ error: "Select a valid role." }, { status: 400 });
  if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

  // Multi-branch: resolve the caller's branch scope first. Only a Super
  // Admin may create a Super Admin (admin with no branch) or a user in
  // another branch; a Branch Admin's new users are forced into their branch.
  const scoped = await scopeFor(request, ctx.auth.user);
  if (scoped.error) return scoped.error;
  const { scope } = scoped;
  const requestedBranchId =
    body.branchId === undefined || body.branchId === null || body.branchId === "" ? null : String(body.branchId);
  let branchId: string | null;
  try {
    // A Super Admin is admin + no branch: never default-stamp them into Main.
    branchId = role === "admin" ? requestedBranchId : await stampBranch(scope, requestedBranchId);
  } catch (err) {
    const denied = branchAccessResponse(err);
    if (denied) return denied;
    throw err;
  }
  if (role === "admin" && branchId) {
    return NextResponse.json(
      { error: "An administrator with a branch is a Branch Admin. Use the branch_admin role, or clear the branch to create a Super Admin." },
      { status: 400 }
    );
  }
  if (role === "branch_admin" && !branchId) {
    return NextResponse.json({ error: "A Branch Admin must be assigned to a branch." }, { status: 400 });
  }
  if (!scope.isSuperAdmin && (role === "admin" || !branchId)) {
    return NextResponse.json(
      { error: "Only a Super Admin can create a Super Admin account.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  const branchError = await branchExistsError(branchId);
  if (branchError) return branchError;
  // Extra multi-branch grants: Super Admin only, never for a Super Admin.
  const branchAccessIds: string[] = Array.isArray(body.branchAccessIds)
    ? Array.from(new Set(body.branchAccessIds.map((v: unknown) => String(v)).filter(Boolean)))
    : [];
  if (branchAccessIds.length && !scope.isSuperAdmin) {
    return NextResponse.json(
      { error: "Only a Super Admin can grant access to additional branches.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  for (const extraId of branchAccessIds) {
    const extraError = await branchExistsError(extraId);
    if (extraError) return extraError;
  }

  // No privilege escalation: a non-admin can only create users with permissions they hold themselves.
  if (!ctx.isAdmin) {
    if (role === "admin") return NextResponse.json({ error: "Only an administrator can create administrator accounts." }, { status: 403 });
    const beyond = keysBeyondActor(ctx.actorMap, await effectiveMapForUser({ role, permissionOverrides }));
    if (beyond.length) {
      return NextResponse.json({ error: `You cannot grant permissions you do not hold: ${beyond.join(", ")}`, code: "PRIVILEGE_ESCALATION" }, { status: 403 });
    }
  }

  const duplicate = await prisma.erpUser.findFirst({
    where: { OR: [{ username: { equals: username, mode: "insensitive" } }, { email: { equals: email, mode: "insensitive" } }] },
    select: { username: true, email: true },
  });
  if (duplicate) return NextResponse.json({ error: "That username or email is already in use." }, { status: 409 });

  // Create the login and its HR employee together, so neither exists without the other.
  const passwordHash = await bcrypt.hash(password, 12);
  const { user, link } = await prisma.$transaction(async (tx) => {
  const user = await tx.erpUser.create({
    data: {
      name,
      phone,
      username,
      email,
      passwordHash,
      role,
      designation: String(body.designation || "").trim().slice(0, 100),
      department: String(body.department || "").trim().slice(0, 100),
      status: body.status === "suspended" ? "suspended" : "active",
      avatar: String(body.avatar || name.split(/\s+/).map((part: string) => part[0]).join("").slice(0, 2) || username.slice(0, 2)).toUpperCase().slice(0, 4),
      badgeColor: String(body.badgeColor || "bg-slate-600 text-white").slice(0, 80),
      permissionOverrides: Object.keys(permissionOverrides).length ? permissionOverrides : undefined,
      mustChangePassword: body.mustChangePassword !== false,
      branchId,
    },
  });
  if (branchAccessIds.length) {
    await tx.userBranchAccess.createMany({
      data: branchAccessIds
        .filter((extraId) => extraId !== branchId)
        .map((extraId) => ({ userId: user.id, branchId: extraId, grantedById: ctx.auth.user.id })),
      skipDuplicates: true,
    });
  }
  const link = await linkOrCreateEmployeeForUser(tx, user);
  // The linked HR employee lives in the same branch as the login. Only
  // stamp a freshly created / unassigned employee; never silently move an
  // existing employee from another branch by linking a login to them.
  if (branchId && !link.employee.branchId) {
    await tx.employee.update({ where: { id: link.employee.id }, data: { branchId } });
  }
  return { user, link };
  });
  if (link.action === "created") await HrmService.initEmployeeLeaveBalances(link.employee.id).catch(() => null);
  await logAdminChange(ctx, `Created user @${user.username} with role '${role}' (HR employee ${link.action === "created" ? "created" : "linked"}: ${link.employee.name})`, `ErpUser:${user.id}`);
  const full = await prisma.erpUser.findUniqueOrThrow({
    where: { id: user.id },
    include: { employee: { select: LINKED_EMPLOYEE_SELECT }, branchAccesses: { select: { branchId: true } } },
  });
  return NextResponse.json({ user: withEmployee(full, await branchLabelMap()), employeeLink: link.action }, { status: 201 });
}
