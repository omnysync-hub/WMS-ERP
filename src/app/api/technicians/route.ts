import { formatPktTime, pktTodayStart } from "@/lib/pktTime";
export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { requireOfficePermission, resolveJobsActor } from "@/lib/auth/erpActor";
import {
  canSeeCustomerContact,
  canSeeTechnicianLocation,
  canSeeTechnicianPhone,
  stripCustomerContact,
  stripEmployeeSecrets,
} from "@/lib/auth/exposure";
import { resolveWorkshopIdentity } from "@/lib/auth/workshopGate";
import { prisma } from "@/lib/prisma";
import {
  UnifiedAttendanceService,
  punchSiteLabel,
} from "@/lib/services/UnifiedAttendanceService";
import { locationStateFor } from "@/lib/telemetryIngest";
import {
  branchErrorResponse,
  branchScopeOrError,
  branchWhere,
} from "@/app/api/dashboards/_branchScope";

export async function GET(req: NextRequest) {
  const resolved = await resolveJobsActor(req);
  if (resolved.error) return resolved.error;
  const actor = resolved.actor;
  const isTech = (actor?.role || "").toLowerCase() === "technician";

  const startOfToday = pktTodayStart(); // Pakistan calendar day (server clock is UTC)

  // Mobile technicians can safely view their own technician record
  if (isTech) {
    try {
      const technicians = await prisma.employee.findMany({
        where: {
          id: actor.id,
          AND: [
            {
              OR: [
                { active: true },
                { status: { equals: "Active", mode: "insensitive" } },
              ],
            },
          ],
        },
        // Select whitelist (scaling fix 2026-12-14): the bare include
        // shipped the technician's full Employee row — faceEmbedding,
        // mobilePasswordHash, salary/bank/CNIC fields — plus full Job
        // rows incl. base64 completionPhotos, to the phone on every call.
        // Profile fields the app displays are all kept.
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          role: true,
          department: true,
          designation: true,
          employmentType: true,
          joinDate: true,
          status: true,
          active: true,
          faceEnrolled: true,
          mobileLoginActive: true,
          appAccessMain: true,
          appAccessBikes: true,
          appAccessHvac: true,
          mobileUsername: true,
          lat: true,
          lng: true,
          lastPingAt: true,
          lastPingAccuracy: true,
          lastGoodFixAt: true,
          createdAt: true,
          jobs: {
            where: { status: { in: ["Assigned", "Accepted", "InProgress", "Paused"] } },
            select: {
              id: true,
              jobNumber: true,
              jobType: true,
              remarks: true,
              status: true,
              customerId: true,
              assignedTechnicianId: true,
              createdAt: true,
              customer: {
                select: {
                  id: true,
                  name: true,
                  phone: true,
                  addressText: true,
                  lat: true,
                  lng: true,
                },
              },
            },
          },
          attendanceLogs: {
            where: { timestamp: { gte: startOfToday } },
            orderBy: { timestamp: "desc" },
            take: 10,
            include: { geofenceZone: true },
          },
        },
      });
      // Own record only — but never ship credential/face/salary fields,
      // even to the employee themselves (QA 2026-12-14 sibling sweep).
      return NextResponse.json(
        technicians.map((t) => ({
          ...stripEmployeeSecrets(t),
          lat: t.lat ?? null,
          lng: t.lng ?? null,
          lastPingAt: t.lastPingAt ?? null,
        }))
      );
    } catch (err: any) {
      return NextResponse.json({ error: err.message }, { status: 500 });
    }
  }

  // QA 2026-12-14 (P1): this gate used to accept jobs.view_directory,
  // which nearly every role holds — Creator/cashier/purchasing all read
  // 98 technicians' live lat/lng + phone. The roster now requires a
  // permission that represents an actual need for it (create/assign a
  // job, dispatch, HR roster, storekeeper queue, audit verify), and the
  // location/phone fields are stripped below for everyone except
  // dispatch/surveillance/HR(phone) — see src/lib/auth/exposure.ts.
  const gate = await requireOfficePermission(req, [
    "jobs.create_job",
    "jobs.reassign_tech",
    "jobs.manage",
    "jobs.verify",
    "dispatch.view_map",
    "dispatch.assign_job",
    "dispatch.surveillance",
    "hrm.view_employees",
    "inventory.storekeeper_queue",
  ]);
  if (gate.error) return gate.error;
  // Supervisor/manager-designation staff (ERP role "technician" is already
  // refused by requireOfficePermission; this covers office logins linked
  // to a supervisor employee record) count as dispatch for location.
  const workshopIdentity = await resolveWorkshopIdentity(gate.actor).catch(() => null);
  const isWorkshopLead =
    workshopIdentity?.isWorkshopStaff &&
    (workshopIdentity.workshopRole === "supervisor" || workshopIdentity.workshopRole === "manager");
  const seeLocation = canSeeTechnicianLocation(gate.actor) || isWorkshopLead;
  const seePhone = canSeeTechnicianPhone(gate.actor) || isWorkshopLead;
  const seeCustomerContact = canSeeCustomerContact(gate.actor);
  const { scope, error: branchError } = await branchScopeOrError(req, gate.actor);
  if (branchError) return branchError;
  const bw = branchWhere(scope);
  try {

    // The two reads are independent — run them in one parallel batch.
    // The employee query selects only the scalars the formatter below reads
    // (the full row carries faceEmbedding and other data this endpoint never
    // ships); relations are unchanged, so the response is identical.
    const [technicians, unassignedJobs] = await Promise.all([
      prisma.employee.findMany({
        where: {
          OR: [
            { role: { equals: "technician", mode: "insensitive" } },
            { designation: { contains: "technician", mode: "insensitive" } },
            { department: { equals: "Operations", mode: "insensitive" } },
          ],
          // Branch fragment ANDed: for Main it is itself an OR
          // (branchId = main OR null legacy) and must not overwrite
          // the role OR above.
          AND: [
            bw,
            {
              OR: [
                { active: true },
                { status: { equals: "Active", mode: "insensitive" } },
              ],
            },
          ],
        },
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          lat: true,
          lng: true,
          lastPingAt: true,
          lastPingAccuracy: true,
          lastGoodFixAt: true,
          jobs: {
            where: { status: { in: ["Assigned", "Accepted", "InProgress", "Paused"] }, ...bw },
            // Select whitelist (scaling fix 2026-12-14): `include:
            // { customer: true }` also shipped every Job scalar — incl.
            // the base64 completionPhotos — for every active job of every
            // technician, though the formatter below reads only
            // id/jobNumber/status/customer.name.
            select: {
              id: true,
              jobNumber: true,
              status: true,
              customer: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { name: "asc" },
      }),
      prisma.job.findMany({
        where: { status: "Created", assignedTechnicianId: null, ...bw },
        // Select whitelist (scaling fix 2026-12-14): full Job rows shipped
        // completionPhotos/remarks to the dispatch map; consumers read
        // id/jobNumber/jobType/status/createdAt + customer name/address/
        // coordinates + the technician-name sources below.
        select: {
          id: true,
          jobNumber: true,
          jobType: true,
          status: true,
          remarks: true,
          createdAt: true,
          customerId: true,
          assignedTechnicianId: true,
          customer: {
            select: {
              id: true,
              name: true,
              phone: true,
              addressText: true,
              lat: true,
              lng: true,
            },
          },
          // Same technician sources the jobs data resolves elsewhere:
          // the lead `assignedTechnician` relation plus active assignments.
          assignedTechnician: { select: { id: true, name: true } },
          assignments: {
            where: { status: { not: "Removed" } },
            select: {
              id: true,
              technicianId: true,
              role: true,
              status: true,
              technician: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    // Today's presence from the UNIFIED attendance layer — biometric
    // machine punches merged with app punches (client ask, 2026-12-09:
    // machine attendance must be usable when assigning jobs). Before this,
    // presence here read AttendanceLog only, so machine-only technicians
    // showed "Off Duty" and were filtered out of every assign picker.
    // Presence is reported, never enforced: assignment is not blocked by
    // absence (see JobsService.assertTechniciansExist).
    const [presenceMap, machineSyncStatus] = await Promise.all([
      UnifiedAttendanceService.getTodayPresence(technicians.map((t) => t.id)),
      UnifiedAttendanceService.getMachineSyncStatus(),
    ]);
    const machineSync = {
      lastIngestAt: machineSyncStatus.lastIngestAt?.toISOString() ?? null,
      lastPunchAt: machineSyncStatus.lastPunchAt?.toISOString() ?? null,
    };

    // Additive: resolve a display technician name per job (lead technician
    // first, then the primary active assignment) so dispatch map markers can
    // label by person. Null when the job truly has no technician.
    const unassignedJobsWithTech = unassignedJobs.map((job) => {
      const primaryAssignment =
        job.assignments?.find((a) => a.role === "primary") || job.assignments?.[0];
      return {
        ...job,
        // Unassigned-job rows carry the full customer record; contact
        // details only for roles that dispatch/contact customers.
        customer: seeCustomerContact ? job.customer : stripCustomerContact(job.customer),
        assignedTechnicianName:
          job.assignedTechnician?.name || primaryAssignment?.technician?.name || null,
      };
    });

    // Determine current status based on today's attendance and active jobs.
    // Attendance is the unified record (machine + app): a technician who
    // punched the biometric terminal is checked in exactly like one who
    // punched the app.
    const formatted = technicians.map((tech) => {
      const activeJob = tech.jobs.find((j) => j.status === "InProgress") || tech.jobs[0];
      const presence = presenceMap.get(tech.id);
      const isCheckedIn = presence?.present ?? false;
      const firstCheckIn = presence?.firstCheckIn ?? null;
      const lastCheckOut = presence?.lastCheckOut ?? null;
      const latestPunch = presence?.lastPunch ?? null;

      let currentStatus = "Off Duty";
      if (isCheckedIn) {
        if (activeJob) {
          if (activeJob.status === "InProgress") currentStatus = "On Job";
          else if (activeJob.status === "Paused") currentStatus = "Paused";
          else currentStatus = "Assigned";
        } else {
          currentStatus = "Available & Ready";
        }
      } else if (lastCheckOut) {
        currentStatus = "Checked Out";
      } else {
        currentStatus = "Off Duty";
      }

      // Source of the check-in punch for the assign-surface label:
      // "machine", "app", or "both" when the punch was reported by both
      // (de-duplicated pair).
      const checkInSources = firstCheckIn?.sources ?? [];
      const presenceSource =
        checkInSources.length === 0
          ? null
          : checkInSources.includes("machine") && checkInSources.includes("app")
          ? "both"
          : checkInSources.includes("machine")
          ? "machine"
          : checkInSources.includes("manual") && !checkInSources.includes("app")
          ? "manual"
          : "app";

      return {
        id: tech.id,
        name: tech.name,
        phone: seePhone ? tech.phone : "",
        email: seePhone ? tech.email : null,
        // Honest coordinates: null when no position was ever recorded —
        // never a fabricated fallback city. Consumers that plot pins
        // already skip null coordinates; the roster shows locationState.
        lat: seeLocation ? tech.lat ?? null : null,
        lng: seeLocation ? tech.lng ?? null : null,
        lastPingAt: seeLocation ? tech.lastPingAt : null,
        // Live vs last-known (client complaint 2026-12-11: an offline
        // technician must stay visible at his last known position with
        // its time, not disappear or look live). "offline" = checked in
        // but silent beyond the freshness window; pin renders greyed.
        locationState: seeLocation
          ? locationStateFor(
              tech.lat,
              tech.lng,
              tech.lastPingAt ? new Date(tech.lastPingAt).getTime() : null,
              Date.now()
            )
          : "none",
        lastPingAgeMinutes: seeLocation && tech.lastPingAt
          ? Math.max(
              0,
              Math.round((Date.now() - new Date(tech.lastPingAt).getTime()) / 60000)
            )
          : null,
        // Accuracy radius (m) of the fix behind lat/lng — the live map
        // draws it as the pin's accuracy circle and "±N m" label. Null when
        // the stored position predates accuracy tracking.
        lastPingAccuracy: seeLocation ? tech.lastPingAccuracy ?? null : null,
        lastGoodFixAt: seeLocation ? tech.lastGoodFixAt || null : null,
        currentStatus,
        isCheckedIn,
        checkInTime: firstCheckIn?.timestamp || null,
        checkOutTime: lastCheckOut?.timestamp || null,
        // "Machine" for biometric punches — never the raw terminal
        // serial (punchSiteLabel in the unified attendance layer).
        attendanceZone: latestPunch ? punchSiteLabel(latestPunch) : null,
        // Assign-surface presence block (2026-12-09): today's presence
        // with the first check-in time and where it came from, so the
        // dispatcher sees who is actually present before assigning.
        presence: {
          present: isCheckedIn,
          checkedOut: presence?.checkedOut ?? false,
          punchCount: presence?.punchCount ?? 0,
          firstCheckInAt: firstCheckIn?.timestamp?.toISOString() ?? null,
          firstCheckInTime: firstCheckIn ? formatPktTime(firstCheckIn.timestamp) : null,
          source: presenceSource,
          sources: presence?.sources ?? [],
        },
        activeJobsCount: tech.jobs.length,
        assignedJobs: tech.jobs.map((j) => ({
          id: j.id,
          jobNumber: j.jobNumber,
          status: j.status,
          customerName: j.customer?.name,
        })),
        activeJob: activeJob
          ? {
              id: activeJob.id,
              jobNumber: activeJob.jobNumber,
              customerName: activeJob.customer.name,
              status: activeJob.status,
            }
          : null,
      };
    });

    const { searchParams } = new URL(req.url);
    const presentOnly = searchParams.get("presentOnly") === "true";

    const presentTechnicians = formatted.filter((t) => t.isCheckedIn);
    const outputTechnicians = presentOnly ? presentTechnicians : formatted;

    return NextResponse.json({
      technicians: outputTechnicians,
      presentTechnicians,
      allTechnicians: formatted,
      unassignedJobs: unassignedJobsWithTech,
      totalCount: formatted.length,
      presentCount: presentTechnicians.length,
      offDutyCount: formatted.length - presentTechnicians.length,
      // Biometric sync freshness so assign surfaces can show how current
      // the machine presence is (the ZLink sync runs every 10 minutes).
      machineSync,
    });
  } catch (err: any) {
    const branchResponse = branchErrorResponse(err);
    if (branchResponse) return branchResponse;
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
