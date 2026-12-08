import { NextResponse } from "next/server";

import { isTrustedPlatformOrigin } from "@/lib/auth/request";
import { getCurrentPlatformViewer } from "@/lib/auth/session";
import {
  assignMemberToCircle,
  assignCircleMembers,
  addCircleAffiliation,
  type LastSeatChoice,
  endMemberCircleAssignment,
  OpsRepositoryError,
} from "@/lib/platform/ops-repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type CircleAssignmentRequestBody = {
  circleId?: unknown;
  memberIds?: unknown;
  kind?: unknown;
  assignmentId?: unknown;
  lastSeatChoice?: unknown;
  replacementMemberId?: unknown;
  memberId?: unknown;
  exceptionReason?: unknown;
  reviewId?: unknown;
};

function json(body: unknown, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function repositoryErrorResponse(error: OpsRepositoryError) {
  const status =
    error.code === "forbidden"
      ? 403
      : error.code === "not_found"
        ? 404
        : error.code === "conflict"
          ? 409
          : 400;
  return json({ error: error.message }, status);
}

export async function POST(request: Request) {
  if (!isTrustedPlatformOrigin(request)) {
    return json({ error: "Request origin is not allowed." }, 403);
  }

  const viewer = await getCurrentPlatformViewer();
  if (!viewer) {
    return json({ error: "Operator account access is required." }, 401);
  }

  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return json({ error: "JSON is required." }, 415);
  }

  const body = (await request.json().catch(() => null)) as CircleAssignmentRequestBody | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Choose a member and Circle." }, 400);
  if (body.kind !== undefined && body.kind !== "affiliation") return json({ error: "Choose a valid placement type." }, 400);
  if (body.memberIds !== undefined && (body.memberId !== undefined || body.kind !== undefined || body.reviewId !== undefined)) {
    return json({ error: "Choose either multiple primary placements or one additional Circle seat." }, 400);
  }
  if (body.kind === "affiliation" && body.reviewId !== undefined) return json({ error: "Review additional Circle seats separately." }, 400);
  const circleId = typeof body.circleId === "string" ? body.circleId : "";
  const memberId = typeof body?.memberId === "string" ? body.memberId : "";

  try {
    if (body?.kind === "affiliation") {
      const seat = await addCircleAffiliation({
        actorAuthUserId: viewer.authUserId, circleId, memberId,
        exceptionReason: typeof body.exceptionReason === "string" ? body.exceptionReason : undefined,
      });
      return json({ seat }, seat.created ? 201 : 200);
    }
    if (body?.memberIds !== undefined) {
      if (!Array.isArray(body.memberIds) || body.memberIds.length < 1 || body.memberIds.length > 100 || !body.memberIds.every(id => typeof id === "string")) {
        return json({error:"Choose the members to place."},400);
      }
      const assignments = await assignCircleMembers({
        actorAuthUserId: viewer.authUserId, circleId, memberIds: body.memberIds,
        exceptionReason: typeof body.exceptionReason === "string" ? body.exceptionReason : undefined,
      });
      return json({ assignments }, assignments.some(assignment => assignment.created) ? 201 : 200);
    }
    const assignment = await assignMemberToCircle({
      actorAuthUserId: viewer.authUserId,
      circleId,
      memberId,
      exceptionReason: typeof body?.exceptionReason === "string" ? body.exceptionReason : undefined,
      reviewId: typeof body?.reviewId === "string" ? body.reviewId : undefined,
    });
    // The transaction queues durable follow-up; provider work runs in the worker.
    return json({ assignment }, assignment.created ? 201 : 200);
  } catch (error) {
    if (error instanceof OpsRepositoryError) return repositoryErrorResponse(error);

    console.error("Operations Circle assignment could not be created", {
      errorType: error instanceof Error ? error.name : "UnknownError",
    });
    return json({ error: "The Circle assignment could not be created." }, 503);
  }
}

export async function PATCH(request: Request) {
  if (!isTrustedPlatformOrigin(request)) {
    return json({ error: "Request origin is not allowed." }, 403);
  }

  const viewer = await getCurrentPlatformViewer();
  if (!viewer) {
    return json({ error: "Operator account access is required." }, 401);
  }

  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return json({ error: "JSON is required." }, 415);
  }

  const body = (await request.json().catch(() => null)) as CircleAssignmentRequestBody | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Choose the placement to remove." }, 400);
  if (body.assignmentId !== undefined && typeof body.assignmentId !== "string") return json({ error: "Choose the current placement." }, 400);
  if (body.lastSeatChoice !== undefined && (typeof body.lastSeatChoice !== "string" || !["archive", "vacant", "replace"].includes(body.lastSeatChoice))) return json({ error: "Choose what happens to the empty Circle." }, 400);
  if (body.replacementMemberId !== undefined && typeof body.replacementMemberId !== "string") return json({ error: "Choose a replacement founder or admin." }, 400);
  if (body.lastSeatChoice === "replace" && (typeof body.replacementMemberId !== "string" || !body.replacementMemberId.trim())) return json({ error: "Choose a replacement founder or admin." }, 400);
  const memberId = typeof body.memberId === "string" ? body.memberId : "";
  const circleId = body.circleId === undefined ? undefined : typeof body.circleId === "string" ? body.circleId : "";

  try {
    const assignment = await endMemberCircleAssignment({
      actorAuthUserId: viewer.authUserId,
      circleId,
      ...(typeof body?.assignmentId === "string" ? { assignmentId: body.assignmentId } : {}),
      ...(typeof body?.lastSeatChoice === "string" ? { lastSeatChoice: body.lastSeatChoice as LastSeatChoice } : {}),
      ...(typeof body?.replacementMemberId === "string" ? { replacementMemberId: body.replacementMemberId } : {}),
      memberId,
    });
    return json({ assignment });
  } catch (error) {
    if (error instanceof OpsRepositoryError) return repositoryErrorResponse(error);

    console.error("Operations Circle assignment could not be ended", {
      errorType: error instanceof Error ? error.name : "UnknownError",
    });
    return json({ error: "The Circle assignment could not be ended." }, 503);
  }
}
