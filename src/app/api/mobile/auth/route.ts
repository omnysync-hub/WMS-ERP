export const dynamic = "force-dynamic";

import { NextRequest, NextResponse } from "next/server";
import { loginRateLimit } from "@/lib/rateLimit";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { AuditService } from "@/lib/services/AuditService";
import { normalizeAppId, employeeHasAppAccess, appAccessSummary, APP_LABELS } from "@/lib/auth/appAccess";
import {
  signMobileToken,
  verifyMobileToken,
  resolveCaller,
  comparePassword,
  MOBILE_LOGIN_LOCKOUT_THRESHOLD,
  MOBILE_LOGIN_LOCKOUT_MINUTES,
} from "@/lib/auth/mobileAuth";
import {
  actorBranchId,
  branchForEmployee,
  branchProfile,
  branchWhere,
  callerCanAccessEmployee,
} from "../_branch";

/**
 * Mobile Authentication & Profile Hydration API
 * Handles login, session verification, and initial mobile state hydration for both
 * Field Technicians and Office/General Staff.
 */

/**
 * App-facing configuration the software side controls (Settings ›
 * Storekeeper Contact). Handed to the app at login and on every profile
 * refresh so a changed number reaches phones without an app update.
 */
async function readAppConfig(): Promise<{ storekeeperPhone: string | null }> {
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: "storekeeper_phone" } });
    const value = typeof row?.value === "string" ? row.value.trim() : "";
    return { storekeeperPhone: value || null };
  } catch {
    return { storekeeperPhone: null }; // AppSetting table not migrated yet
  }
}

export async function POST(req: NextRequest) {
  const b0: any = await req.clone().json().catch(() => ({}));
  const rl = loginRateLimit("mobile", req.headers, String(b0.username || b0.phone || b0.email || b0.employeeId || ""));
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `Too many sign-in attempts from this network. Try again in ${Math.ceil(rl.retryAfterSeconds / 60)} minute(s).`, code: "RATE_LIMITED" },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSeconds) } }
    );
  }
  try {
    const body = await req.json();
    const { phone, email, employeeId, username, password, pin, deviceId, deviceName } = body;
    const appId = normalizeAppId((body as any)?.appId ?? (body as any)?.app);
    const credentialInput = password || pin;

    if (
      typeof deviceId !== "string" ||
      deviceId.trim().length < 16 ||
      deviceId.trim().length > 128
    ) {
      return NextResponse.json(
        { error: "A valid app device identity is required. Update the mobile app and try again." },
        { status: 400 }
      );
    }

    // 1. Password is mandatory for mobile authentication
    if (!credentialInput || typeof credentialInput !== "string" || credentialInput.trim().length === 0) {
      return NextResponse.json(
        { error: "Password is required for mobile authentication." },
        { status: 400 }
      );
    }

    let employee = null;

    if (username) {
      const cleanUsername = String(username).trim().toLowerCase();
      employee = await prisma.employee.findFirst({
        where: {
          mobileUsername: { equals: cleanUsername, mode: "insensitive" },
          active: true,
        },
      });
    } else if (employeeId) {
      employee = await prisma.employee.findUnique({
        where: { id: employeeId },
      });
    } else if (phone) {
      // Exact match on a canonical phone form (no more "last 7 digits contains").
      const wanted = canonicalPhone(String(phone));
      if (!wanted) {
        return NextResponse.json({ error: "Enter your full mobile number." }, { status: 400 });
      }
      // Stored numbers use mixed formatting ("0300-123 4567", "+92 300…"), so compare canonically
      // in code over the (small) active-staff list, then load the single match.
      const candidates = await prisma.employee.findMany({
        where: { active: true, phone: { not: "" } },
        select: { id: true, phone: true },
      });
      const matchIds = candidates.filter((c) => canonicalPhone(c.phone || "") === wanted).map((c) => c.id);
      const matches = matchIds.length === 1
        ? [await prisma.employee.findUnique({ where: { id: matchIds[0] } })].filter(Boolean)
        : matchIds;
      if (matches.length > 1) {
        return NextResponse.json(
          { error: "This mobile number is linked to more than one employee. Sign in with your employee ID or email, or ask HR to fix the duplicate." },
          { status: 409 }
        );
      }
      employee = (matches[0] as typeof employee) ?? null;
    } else if (email) {
      employee = await prisma.employee.findFirst({
        where: {
          email: { equals: email, mode: "insensitive" },
          active: true,
        },
      });
    }

    if (!employee) {
      return NextResponse.json(
        { error: "No active employee found with this username, phone or email. Check the spelling or ask HR to set up your mobile login.", code: "EMPLOYEE_NOT_FOUND" },
        { status: 401 }
      );
    }

    // 2. Account general active check
    if (!employee.active) {
      return NextResponse.json(
        { error: "Your employee account is inactive. Contact HR.", code: "ACCOUNT_INACTIVE" },
        { status: 403 }
      );
    }

    // 3. Mobile access provisioned and active check
    if (!employee.mobileLoginActive) {
      return NextResponse.json(
        { error: "Mobile app access is not enabled for this account. Ask HR to enable it (HR › Employees › Mobile login).", code: "MOBILE_ACCESS_DISABLED" },
        { status: 403 }
      );
    }

    // 3b. Per-app provisioning check: when the app identifies itself, the
    // employee must be enabled for THAT app in HR (Mobile Access tab).
    if (appId && !employeeHasAppAccess(employee, appId)) {
      return NextResponse.json(
        {
          error: `Your account is not enabled for the ${APP_LABELS[appId]}. Ask HR to enable it (HR > Employees > Mobile Access).`,
          code: "APP_ACCESS_DISABLED",
          app: appId,
        },
        { status: 403 }
      );
    }

    // 4. Brute-force lockout check (Checked strictly BEFORE password comparison)
    const now = new Date();
    if (employee.lockedUntil && new Date(employee.lockedUntil) > now) {
      const remainingSeconds = Math.ceil(
        (new Date(employee.lockedUntil).getTime() - now.getTime()) / 1000
      );
      const remainingMinutes = Math.ceil(remainingSeconds / 60);

      return NextResponse.json(
        {
          error: `Account is temporarily locked due to excessive failed attempts. Please try again in ${remainingMinutes} minute(s).`,
          isLocked: true,
          lockedUntil: employee.lockedUntil,
          remainingSeconds,
          remainingMinutes,
        },
        {
          status: 423, // 423 Locked
          headers: { "Retry-After": remainingSeconds.toString() },
        }
      );
    }

    // 5. Password Hash presence check
    if (!employee.mobilePasswordHash) {
      return NextResponse.json(
        { error: "Mobile password has not been provisioned. Please contact HR to set up your mobile login." },
        { status: 401 }
      );
    }

    // 6. Cryptographic Password verification
    const isPasswordValid = await comparePassword(credentialInput, employee.mobilePasswordHash);

    if (!isPasswordValid) {
      const nextFailedAttempts = (employee.failedLoginAttempts || 0) + 1;

      if (nextFailedAttempts >= MOBILE_LOGIN_LOCKOUT_THRESHOLD) {
        const lockoutUntil = new Date(Date.now() + MOBILE_LOGIN_LOCKOUT_MINUTES * 60 * 1000);
        await prisma.employee.update({
          where: { id: employee.id },
          data: {
            failedLoginAttempts: nextFailedAttempts,
            lockedUntil: lockoutUntil,
          },
        });

        return NextResponse.json(
          {
            error: `Incorrect password. Maximum failed attempts (${MOBILE_LOGIN_LOCKOUT_THRESHOLD}) reached. Account is locked for ${MOBILE_LOGIN_LOCKOUT_MINUTES} minutes.`,
            isLocked: true,
            lockedUntil: lockoutUntil,
            remainingAttempts: 0,
          },
          { status: 401 }
        );
      }

      await prisma.employee.update({
        where: { id: employee.id },
        data: {
          failedLoginAttempts: nextFailedAttempts,
        },
      });

      const remainingAttempts = MOBILE_LOGIN_LOCKOUT_THRESHOLD - nextFailedAttempts;
      return NextResponse.json(
        {
          error: `Incorrect password. Please try again. ${remainingAttempts} attempt(s) remaining.`,
          remainingAttempts,
        },
        { status: 401 }
      );
    }

    // 7. Enforce one physical app installation per employee account.
    const cleanDeviceId = deviceId.trim();
    const sessionId = crypto.randomUUID();
    const sessionStartedAt = new Date();
    const bound = await prisma.employee.updateMany({
      where: {
        id: employee.id,
        OR: [{ mobileDeviceId: null }, { mobileDeviceId: cleanDeviceId }],
      },
      data: {
        failedLoginAttempts: 0,
        lockedUntil: null,
        mobileDeviceId: cleanDeviceId,
        mobileDeviceLabel:
          typeof deviceName === "string" ? deviceName.trim().slice(0, 120) || null : null,
        mobileSessionId: sessionId,
        mobileSessionApp: appId,
        mobileSessionStartedAt: sessionStartedAt,
        lastMobileSessionAt: sessionStartedAt,
      },
    });
    if (bound.count !== 1) {
      await AuditService.logActivity({
        actorName: employee.name,
        actorRole: employee.role,
        actorId: employee.id,
        category: "DATA_MUTATION",
        action: "MOBILE_LOGIN_BLOCKED_DIFFERENT_DEVICE",
        target: `Employee: ${employee.name} (${employee.id})`,
        metadata: {
          employeeId: employee.id,
          attemptedDeviceId: cleanDeviceId,
          attemptedDeviceName:
            typeof deviceName === "string" ? deviceName.trim().slice(0, 120) || null : null,
          boundDeviceId: employee.mobileDeviceId,
          boundDeviceName: employee.mobileDeviceLabel,
          attemptedAt: sessionStartedAt.toISOString(),
        },
        ipAddress: req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || undefined,
      });
      return NextResponse.json(
        {
          error: "This account is already signed in on another device. Sign out there first or ask an administrator to reset the mobile session.",
          code: "DEVICE_ALREADY_BOUND",
        },
        { status: 409 }
      );
    }

    // Issue cryptographically signed mobile session token (HMAC-SHA256)
    const token = signMobileToken(employee.id, sessionStartedAt.getTime(), sessionId);
    // Technician's own branch (main-branch default for legacy employees /
    // old app versions, which simply ignore the additive field).
    const branch = await branchForEmployee(employee.id);

    return NextResponse.json({
      success: true,
      token,
      appConfig: await readAppConfig(),
      employee: {
        id: employee.id,
        name: employee.name,
        phone: employee.phone,
        email: employee.email,
        role: employee.role, // "technician" | "dispatcher" | "accountant" | "admin" | "storekeeper" | "call_center" | "hr"
        department: employee.department,
        designation: employee.designation,
        employmentType: employee.employmentType,
        faceEnrolled: employee.faceEnrolled,
        status: employee.status,
        reportingManagerId: employee.reportingManagerId,
        branch: branchProfile(branch),
        appAccess: appAccessSummary(employee),
      },
    });
  } catch (err: any) {
    console.error("Mobile login failed", err);
    return NextResponse.json({ error: "Sign-in is temporarily unavailable. Please try again." }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const employeeId = searchParams.get("employeeId");

    if (!employeeId) {
      return NextResponse.json(
        { error: "employeeId query parameter is required." },
        { status: 400 }
      );
    }

    const caller = await resolveCaller(req);
    if (!caller) {
      return NextResponse.json({ error: "Valid session required." }, { status: 401 });
    }
    if (caller.id !== employeeId && !caller.isAdminOrHr) {
      return NextResponse.json({ error: "You can only view your own mobile profile." }, { status: 403 });
    }
    if (!(await callerCanAccessEmployee(caller, employeeId))) {
      return NextResponse.json({ error: "This employee belongs to another branch." }, { status: 403 });
    }
    const branch = await branchForEmployee(
      employeeId,
      caller.id === employeeId ? actorBranchId(caller) : null
    );

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: {
        reportingManager: {
          select: { id: true, name: true, phone: true, designation: true },
        },
        leaveBalances: {
          include: { leaveType: true },
        },
      },
    });

    if (!employee) {
      return NextResponse.json({ error: "Employee not found." }, { status: 404 });
    }

    let technicianData = null;

    if (employee.role === "technician") {
      const [activeJobsCount, unreadRequestsCount, pendingAdvances] = await Promise.all([
        prisma.job.count({
          where: {
            assignedTechnicianId: employee.id,
            status: { in: ["Assigned", "Accepted", "InProgress", "Paused"] },
            ...branchWhere(branch),
          } as any,
        }),
        prisma.mobileAppRequest.count({
          where: {
            recipientId: employee.id,
            deliveryStatus: { in: ["queued", "sent", "delivered"] },
          },
        }),
        prisma.employeeAdvance.findMany({
          where: { employeeId: employee.id, status: "approved" },
          orderBy: { createdAt: "desc" },
          take: 5,
        }),
      ]);

      technicianData = {
        activeJobsCount,
        unreadRequestsCount,
        pendingAdvances,
      };
    }

    const recentAttendance = await prisma.attendanceLog.findMany({
      where: { employeeId: employee.id, ...branchWhere(branch) } as any,
      orderBy: { timestamp: "desc" },
      take: 7,
    });

    return NextResponse.json({
      appConfig: await readAppConfig(),
      employee: {
        id: employee.id,
        name: employee.name,
        phone: employee.phone,
        email: employee.email,
        role: employee.role,
        department: employee.department,
        designation: employee.designation,
        employmentType: employee.employmentType,
        faceEnrolled: employee.faceEnrolled,
        status: employee.status,
        joinDate: employee.joinDate,
        branch: branchProfile(branch),
        reportingManager: employee.reportingManager,
      },
      leaveBalances: employee.leaveBalances,
      recentAttendance,
      technicianData,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const verified = verifyMobileToken(req.headers.get("authorization") || "");
  if (!verified?.sessionId) {
    return NextResponse.json({ error: "Valid mobile session required." }, { status: 401 });
  }

  await prisma.employee.updateMany({
    where: { id: verified.employeeId, mobileSessionId: verified.sessionId },
    data: {
      mobileDeviceId: null,
      mobileDeviceLabel: null,
      mobileSessionId: null,
      mobileSessionStartedAt: null,
      lastMobileSessionAt: new Date(),
    },
  });

  return NextResponse.json({ success: true });
}

/**
 * Canonical Pakistani-style phone: digits only, "0092…" / "92…" / "3…" -> "03…".
 * Returns null for inputs too short to identify one person (< 10 digits).
 */
function canonicalPhone(raw: string): string | null {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("92") && d.length === 12) d = "0" + d.slice(2);
  else if (d.length === 10 && d.startsWith("3")) d = "0" + d;
  return d.length >= 10 ? d : null;
}
