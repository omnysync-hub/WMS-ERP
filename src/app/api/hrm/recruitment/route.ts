export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { HrmService } from "@/lib/services/HrmService";
import { requirePermission } from "@/lib/auth/erpActor";
import {
  branchAccessResponse,
  branchExistsError,
  branchLabel,
  branchLabelMap,
  canAccessBranchId,
  filterByBranch,
  scopeFor,
  stampBranch,
  type BranchScope,
} from "@/app/api/hrm/_branchScope";

/** 403 when the candidate belongs to another branch, 404 when missing. */
async function candidateScopeError(scope: BranchScope, candidateId: string) {
  const candidate = await prisma.candidate.findUnique({
    where: { id: candidateId },
    select: { id: true, branchId: true },
  });
  if (!candidate) return NextResponse.json({ error: "Candidate not found." }, { status: 404 });
  if (!(await canAccessBranchId(scope, candidate.branchId))) {
    return NextResponse.json(
      { error: "This candidate belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
      { status: 403 }
    );
  }
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.view_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const { searchParams } = new URL(req.url);
    const view = searchParams.get("view"); // requisitions | candidates
    const stage = searchParams.get("stage") || undefined;
    const requisitionId = searchParams.get("requisitionId") || undefined;

    // Requisitions have no branchId in the schema yet, so they stay visible
    // (like shared customers/vendors) but their nested candidates are
    // branch-filtered; the candidate list itself is fully branch-scoped.
    const stripCandidates = async (requisitions: any[]) => {
      const out = [];
      for (const r of requisitions) {
        out.push({ ...r, candidates: await filterByBranch(scope, r.candidates || []) });
      }
      return out;
    };
    if (view === "requisitions") {
      const requisitions = await stripCandidates(await HrmService.listRequisitions());
      return NextResponse.json({ requisitions });
    }

    const [allCandidates, allRequisitions] = await Promise.all([
      HrmService.listCandidates({ stage, requisitionId }),
      HrmService.listRequisitions(),
    ]);
    const labels = await branchLabelMap();
    const candidates = (await filterByBranch(scope, allCandidates)).map((c: any) => ({
      ...c,
      branch: branchLabel(labels, c.branchId),
    }));
    const requisitions = await stripCandidates(allRequisitions);

    return NextResponse.json({ candidates, requisitions });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = requirePermission(req, "hrm.manage_employees");
    if (gate.error) return gate.error;
    const scoped = await scopeFor(req, gate.actor);
    if (scoped.error) return scoped.error;
    const { scope } = scoped;
    const body = await req.json();
    const action = body.action;

    if (action === "create_requisition") {
      const reqRecord = await HrmService.createRequisition({
        role: body.role,
        department: body.department,
        headcount: body.headcount,
        reason: body.reason,
      });
      return NextResponse.json({ requisition: reqRecord }, { status: 201 });
    } else if (action === "approve_requisition") {
      const reqRecord = await HrmService.approveRequisition(
        body.requisitionId,
        gate.actor.name
      );
      return NextResponse.json({ requisition: reqRecord });
    } else if (action === "create_candidate") {
      const requestedBranchId =
        body.branchId === undefined || body.branchId === null || body.branchId === "" ? null : String(body.branchId);
      const branchId = await stampBranch(scope, requestedBranchId);
      const branchError = await branchExistsError(branchId);
      if (branchError) return branchError;
      const created = await HrmService.createCandidate({
        requisitionId: body.requisitionId,
        name: body.name,
        email: body.email,
        phone: body.phone,
        stage: body.stage || "Applied",
        resumeUrl: body.resumeUrl,
        notes: body.notes,
      });
      const candidate = branchId
        ? await prisma.candidate.update({
            where: { id: created.id },
            data: { branchId },
            include: { requisition: true },
          })
        : created;
      return NextResponse.json(
        { candidate: { ...candidate, branch: branchLabel(await branchLabelMap(), (candidate as any).branchId) } },
        { status: 201 }
      );
    } else if (action === "update_stage") {
      const guard = await candidateScopeError(scope, String(body.candidateId || ""));
      if (guard) return guard;
      const candidate = await HrmService.updateCandidateStage(
        body.candidateId,
        body.stage
      );
      return NextResponse.json({ candidate });
    } else if (action === "schedule_interview") {
      const guard = await candidateScopeError(scope, String(body.candidateId || ""));
      if (guard) return guard;
      const interview = await HrmService.scheduleInterview({
        candidateId: body.candidateId,
        scheduledAt: body.scheduledAt,
        interviewer: body.interviewer,
        notes: body.notes,
      });
      return NextResponse.json({ interview }, { status: 201 });
    } else if (action === "create_offer") {
      const guard = await candidateScopeError(scope, String(body.candidateId || ""));
      if (guard) return guard;
      const offer = await HrmService.createOffer({
        candidateId: body.candidateId,
        role: body.role,
        salary: body.salary,
        startDate: body.startDate,
      });
      return NextResponse.json({ offer }, { status: 201 });
    } else if (action === "accept_offer") {
      const offer = await prisma.offer.findUnique({
        where: { id: String(body.offerId || "") },
        select: { candidate: { select: { id: true, branchId: true } } },
      });
      if (!offer) return NextResponse.json({ error: "Offer not found." }, { status: 404 });
      if (!(await canAccessBranchId(scope, offer.candidate.branchId))) {
        return NextResponse.json(
          { error: "This candidate belongs to another branch.", code: "BRANCH_ACCESS_DENIED" },
          { status: 403 }
        );
      }
      const result = await HrmService.acceptOffer(body.offerId);
      // The hired employee joins the candidate's branch.
      if (offer.candidate.branchId && result.newEmployee?.id) {
        await prisma.employee.update({
          where: { id: result.newEmployee.id },
          data: { branchId: offer.candidate.branchId },
        });
        (result.newEmployee as any).branchId = offer.candidate.branchId;
      }
      return NextResponse.json(result);
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err: any) {
    return branchAccessResponse(err) || NextResponse.json({ error: err.message }, { status: 400 });
  }
}
