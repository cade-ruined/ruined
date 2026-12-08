"use client";

import Link from "next/link";
import CirclePlacementRecommendations from "@/components/platform/CirclePlacementRecommendations";
import CirclePlacementReviewQueue from "@/components/platform/CirclePlacementReviewQueue";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { getCirclePlacementIssue } from "@/components/platform/OpsActions";
import { OPERATOR_BUTTON_CLASS, OPERATOR_FIELD_CLASS, OPERATOR_LABEL_TEXT_CLASS } from "@/components/platform/operatorStyles";
import StateLabel from "@/components/platform/StateLabel";
import OperatorDialog from "@/components/platform/OperatorDialog";
import OperatorMemberAvatar from "@/components/platform/OperatorMemberAvatar";
import type { OperatorMemberSummary } from "@/lib/platform/model";
import type { CircleAdminChoices, LastSeatChoice, OpsCircleMemberAssignment, OpsCircleSummary } from "@/lib/platform/ops-repository";

const SECONDARY = "bg-[var(--operator-surface)] text-[color:var(--operator-ink)] inline-flex min-h-11 items-center justify-center rounded-none px-3 py-2 text-sm font-medium underline decoration-[color:var(--operator-ink)]/25 underline-offset-4 hover:text-[var(--operator-danger)] focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-40";
type Notice = { error: boolean; text: string } | null;
type Confirmation =
  | { kind: "remove"; circleId: string; memberId: string; assignmentId: string }
  | { kind: "move"; circleId: string; memberId: string; assignmentId: string; toCircleId: string }
  | { kind: "activate" | "delete" | "archive"; circleId: string }
  | null;

async function request<T>(path: string, method: "POST" | "PATCH" | "DELETE", body: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new Error(typeof payload?.error === "string" ? payload.error : "The change could not be saved. Refresh the Circle and try again.");
  return payload as T;
}

export default function OperatorCirclesManager({
  initialCircles, initialAssignments, candidates, initialMemberId, initialCircleId,
  adminChoices, memberQuery = "", candidateTotal, candidatePage = 1, candidatePageCount = 1, pinnedMemberId, preview, children, communications, shaper,
}: {
  initialCircles: OpsCircleSummary[];
  initialAssignments: OpsCircleMemberAssignment[];
  candidates: OperatorMemberSummary[];
  initialMemberId?: string;
  initialCircleId?: string;
  memberQuery?: string;
  adminChoices?: CircleAdminChoices;
  candidateTotal: number;
  candidatePage?: number;
  candidatePageCount?: number;
  pinnedMemberId?: string;
  preview: boolean;
  children?: ReactNode;
  communications?: ReactNode;
  shaper?: ReactNode;
}) {
  const router = useRouter();
  const [circles, setCircles] = useState(initialCircles);
  const [assignments, setAssignments] = useState(initialAssignments);
  const memberCircle = initialAssignments.find((assignment) => assignment.memberId === initialMemberId && assignment.assignmentKind !== "affiliation")?.circleId;
  const [openCircleId, setOpenCircleId] = useState(initialCircles.some((circle) => circle.id === initialCircleId) ? initialCircleId : memberCircle);
  const [saving, setPending] = useState(false);
  const [refreshingRoster, setRefreshingRoster] = useState(false);
  const pending = saving || refreshingRoster;
  const requestInFlight = useRef(false);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  const [notices, setNotices] = useState<Record<string, Notice>>({});
  const [circleName, setCircleName] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const createButtonRef = useRef<HTMLButtonElement>(null);
  const createNameRef = useRef<HTMLInputElement>(null);
  const [circleQuery, setCircleQuery] = useState("");
  const [circleFilter, setCircleFilter] = useState("current");
  const [exceptionReason, setExceptionReason] = useState("");
  const [bulkSelection, setBulkSelection] = useState<string[]>([]);
  const [affiliateId, setAffiliateId] = useState("");
  const [lastSeatChoice, setLastSeatChoice] = useState<LastSeatChoice | "">("");
  const [replacementMemberId, setReplacementMemberId] = useState("");
  const [confirmationName, setConfirmationName] = useState("");
  const confirmationFieldRef = useRef<HTMLInputElement>(null);
  const destinationFieldRef = useRef<HTMLSelectElement>(null);
  const confirmationTarget = confirmation ? `${confirmation.kind}:${confirmation.circleId}:${"assignmentId" in confirmation ? confirmation.assignmentId : ""}` : null;

  useEffect(() => setCircles(initialCircles), [initialCircles]);
  useEffect(() => {
    setAssignments(initialAssignments);
    setRefreshingRoster(false);
  }, [initialAssignments]);
  useEffect(() => {
    setBulkSelection([]);
    setAffiliateId("");
    setOpenCircleId(initialCircleId ?? memberCircle);
    setConfirmation(null);
  }, [initialCircleId, memberCircle]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const revealCreation = () => {
      if (window.location.hash === "#create-circle") setCreateOpen(true);
    };
    revealCreation();
    window.addEventListener("hashchange", revealCreation);
    return () => window.removeEventListener("hashchange", revealCreation);
  }, []);
  useEffect(() => {
    if (createOpen) createNameRef.current?.focus();
  }, [createOpen]);
  useEffect(() => {
    setLastSeatChoice("");
    setReplacementMemberId("");
    const field = confirmationFieldRef.current ?? destinationFieldRef.current;
    if (!field) return;
    const trigger = document.activeElement;
    field.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [confirmationTarget]);

  const initialMember = candidates.find((member) => member.memberId === initialMemberId);
  const visibleCircles = circles.filter((circle) => circle.id === openCircleId || (
    (circleFilter === "all" || circleFilter === "current" && ["forming", "active", "vacant"].includes(circle.status) || circle.status === circleFilter)
    && `${circle.name} ${circle.shaper?.name ?? ""} ${circle.blockName ?? ""}`.toLowerCase().includes(circleQuery.trim().toLowerCase())
  ));
  function openWorkspace(circleId: string) {
    setOpenCircleId(circleId);
    setExceptionReason("");
    setBulkSelection([]);
    setAffiliateId("");
    setConfirmation(null);
    const params = new URLSearchParams({ circleId });
    if (initialMemberId) params.set("memberId", initialMemberId);
    if (memberQuery) params.set("memberQuery", memberQuery);
    router.push(`/ops/circles?${params.toString()}`, { scroll: false });
  }
  function closeWorkspace() {
    setOpenCircleId(undefined);
    setConfirmation(null);
    router.replace("/ops/circles", { scroll: false });
  }
  function closeCreation() {
    setCreateOpen(false);
    createButtonRef.current?.focus({ preventScroll: true });
  }
  function placementIssue(member: OperatorMemberSummary) {
    const assignment = assignments.find((item) => item.memberId === member.memberId && item.assignmentKind !== "affiliation");
    if (assignment) return `Already in ${circles.find((item) => item.id === assignment.circleId)?.name ?? member.circleName ?? "a Circle"}.`;
    if (member.membershipFunding !== "operator" && member.membershipFunding !== "complimentary" && member.membershipState && member.membershipState !== "active") return `Membership is ${member.membershipState.replaceAll("_", " ")}. Review membership before adding this person.`;
    return getCirclePlacementIssue(member);
  }
  const eligibleMembers = candidates.filter((member) => !placementIssue(member));
  const available = (circle: OpsCircleSummary) => ["forming","active","vacant"].includes(circle.status);
  function transferIssue(member: OpsCircleMemberAssignment) {
    if (member.assignmentKind === "affiliation") return "This is an additional Circle seat. Remove it here, then add an additional seat in the other Circle.";
    const saved = candidates.find((candidate) => candidate.memberId === member.memberId);
    if (member.membershipFunding !== "operator" && member.membershipFunding !== "complimentary" && saved?.membershipState && saved.membershipState !== "active") return "Review this person’s membership before moving them.";
    if (member.administrativeOnboardingState && member.administrativeOnboardingState !== "completed") return "Complete this person’s profile and agreement before moving them.";
    if (member.standingState && member.standingState !== "active" && !(member.standingState === "cancellation_requested" && member.cancellationEffectiveAt && new Date(member.cancellationEffectiveAt).getTime() > Date.now())) return "Review this person’s membership standing before moving them.";
    return member.accountState === "active" && ((member.membershipFunding === "operator" || member.membershipFunding === "complimentary") || member.billingState === "active") && (member.programState === "onboarding" || member.programState === "active")
      ? null : "An active account, active billing and an onboarding or active program are required to move Circles.";
  }

  function beginMove(member: OpsCircleMemberAssignment, panelCircleId: string, toCircleId = "") {
    if (member.assignmentKind === "affiliation") return;
    setExceptionReason("");
    setConfirmation({ kind: "move", circleId: panelCircleId, memberId: member.memberId, assignmentId: member.assignmentId, toCircleId });
  }
  function searchHref(circleId: string, page = 1, query = memberQuery) {
    const params = new URLSearchParams({ circleId });
    if (query) params.set("memberQuery", query);
    if (page > 1) params.set("memberPage", String(page));
    return `/ops/circles?${params.toString()}#member-search-${circleId}`;
  }

  function notice(key: string) {
    const item = notices[key];
    return item ? <p className={`mt-3 text-sm leading-relaxed ${item.error ? "text-[var(--operator-danger)]" : "text-[var(--operator-success-text)]"}`} role={item.error ? "alert" : "status"}>{item.text}</p> : null;
  }
  async function change(key: string, work: () => Promise<string>) {
    if (requestInFlight.current || refreshingRoster) return;
    if (preview) {
      setNotices((current) => ({ ...current, [key]: { error: false, text: "Preview only. No Circle or member record was changed." } }));
      setConfirmation(null);
      return;
    }
    requestInFlight.current = true;
    setPending(true);
    setNotices((current) => ({ ...current, [key]: null }));
    try {
      const text = await work();
      setExceptionReason("");
      setNotices((current) => ({ ...current, [key]: { error: false, text } }));
      setConfirmation(null);
      router.refresh();
    } catch (error) {
      setNotices((current) => ({ ...current, [key]: { error: true, text: error instanceof Error ? error.message : "The change could not be saved." } }));
    } finally {
      requestInFlight.current = false;
      setPending(false);
    }
  }

  async function addMember(event: FormEvent<HTMLFormElement>, circle: OpsCircleSummary, memberId: string) {
    event.preventDefault();
    const member = eligibleMembers.find((candidate) => candidate.memberId === memberId);
    if (!member || !available(circle)) return;
    await change(circle.id, async () => {
      if (circle.activeMembers >= circle.capacity || circle.activeMembers === circle.capacity - 1 && exceptionReason.trim()) {
        await request("/api/ops/circle-placement-reviews", "POST", { memberId: member.memberId, circleId: circle.id, reason: exceptionReason });
        return `Exception requested for ${member.name}. An Administrator must review before placement.`;
      }
      const result = await request<{ assignment: { created: boolean; id: string; assignedAt: string; memberId: string; circleId: string } }>("/api/ops/circle-assignments", "POST", { memberId: member.memberId, circleId: circle.id });
      if (!result.assignment || typeof result.assignment.id !== "string" || !result.assignment.id
        || typeof result.assignment.created !== "boolean" || !Number.isFinite(Date.parse(result.assignment.assignedAt))
        || result.assignment.memberId !== member.memberId || result.assignment.circleId !== circle.id) {
        throw new Error("The response could not be verified. Refresh the Circle to confirm whether the member was added before repeating this action.");
      }
      setRefreshingRoster(true);
      return `${member.name} ${result.assignment.created ? "added to" : "is already in"} ${circle.name}.${circle.status === "forming" ? " Activate this Circle when it is ready." : ""} Connected Calendar changes are queued; check affected Experiences for their sync status.`;
    });
  }

  async function confirmChange(circle: OpsCircleSummary) {
    if (!confirmation || confirmation.circleId !== circle.id) return;
    const currentConfirmation = confirmation;
    if (currentConfirmation.kind === "activate") {
      if (circle.status !== "forming" || circle.activeMembers === 0) return;
      await change(circle.id, async () => {
        const result = await request<{ circle: OpsCircleSummary }>("/api/ops/circles", "PATCH", { circleId: circle.id });
        if (!result.circle || result.circle.id !== circle.id || result.circle.status !== "active" || !Number.isInteger(result.circle.activeMembers) || result.circle.activeMembers < 1) throw new Error("The response could not be verified. Refresh to confirm the Circle status before repeating this action.");
        setCircles((current) => current.map((item) => item.id === circle.id ? { ...item, status: result.circle.status, activeMembers: result.circle.activeMembers } : item));
        return `${circle.name} is active. Members can enter the room once their placement is revealed.`;
      });
    } else if (currentConfirmation.kind === "move") {
      const member = assignments.find((item) => item.assignmentId === currentConfirmation.assignmentId && item.memberId === currentConfirmation.memberId);
      const destination = circles.find((item) => item.id === currentConfirmation.toCircleId);
      const source = circles.find((item) => item.id === member?.circleId);
      if (!member || !source || !destination || source.id === destination.id || !available(destination) || transferIssue(member)) return;
      const requestsReview = destination.activeMembers >= destination.capacity || destination.activeMembers === destination.capacity - 1 && exceptionReason.trim();
      if (!requestsReview && lastSeatIssue(source, true)) return;
      await change(circle.id, async () => {
        if (destination.activeMembers >= destination.capacity || destination.activeMembers === destination.capacity - 1 && exceptionReason.trim()) {
          await request("/api/ops/circle-placement-reviews", "POST", { memberId: member.memberId, circleId: destination.id, reason: exceptionReason });
          return `Move requested for ${member.name}. An Administrator must review the capacity exception.`;
        }
        const result = await request<{ transfer: { id: string; previousAssignmentId: string; assignedAt: string; memberId: string; fromCircleId: string; circleId: string; fromCircleStatus: OpsCircleSummary["status"]; fromBlockId: string | null; fromBlockStatus: OpsCircleSummary["blockStatus"] } }>("/api/ops/circle-transfers", "POST", {
          memberId: member.memberId, fromCircleId: source.id, assignmentId: member.assignmentId, toCircleId: destination.id,
          ...(lastSeatChoice ? { lastSeatChoice, ...(lastSeatChoice === "replace" ? { replacementMemberId } : {}) } : {}),
        });
        const moved = result.transfer;
        if (!moved || typeof moved.id !== "string" || !moved.id || moved.id === member.assignmentId
          || moved.previousAssignmentId !== member.assignmentId || moved.memberId !== member.memberId
          || moved.fromCircleId !== source.id || moved.circleId !== destination.id
          || !Number.isFinite(Date.parse(moved.assignedAt)) || !["active", "forming", "vacant", "archived", "completed"].includes(moved.fromCircleStatus)) {
          throw new Error("The response could not be verified. Refresh both rosters to confirm the move before repeating it.");
        }
        setRefreshingRoster(true);
        return `${member.name} moved from ${source.name} to ${destination.name}. Their history is preserved.${moved.fromCircleStatus === "archived" ? " The empty source Circle is now archived." : ""}${moved.fromBlockStatus === "archived" ? " Its Block is also archived." : ""} Connected Calendar changes are queued; check affected Experiences for their sync status.`;
      });
    } else if (currentConfirmation.kind === "delete" || currentConfirmation.kind === "archive") {
      if (circle.activeMembers || confirmationName.trim() !== circle.name) return;
      const deleting = currentConfirmation.kind === "delete";
      await change("circle-removal", async () => {
        const result = await request<{ circle: { id: string; name: string; outcome: "deleted" | "archived"; blockId?: string | null; blockStatus?: OpsCircleSummary["blockStatus"] } }>(`/api/ops/circles/${encodeURIComponent(circle.id)}`, deleting ? "DELETE" : "PATCH", { confirmationName: confirmationName.trim(), ...(deleting ? {} : { action: "archive" }) });
        if (!result.circle || result.circle.id !== circle.id || result.circle.name !== circle.name || result.circle.outcome !== (deleting ? "deleted" : "archived")) throw new Error("The response could not be verified. Refresh the Circle list before repeating this action.");
        setCircles((current) => deleting ? current.filter((item) => item.id !== circle.id) : current.map((item) => ({ ...item,
          ...(item.id === circle.id ? { status: "archived" as const } : {}),
          ...(result.circle.blockId && item.blockId === result.circle.blockId && result.circle.blockStatus ? { blockStatus: result.circle.blockStatus } : {}),
        })));
        setConfirmationName("");
        return deleting ? `${circle.name} deleted. No member records were removed.` : `${circle.name} archived. Its history is preserved.${result.circle.blockStatus === "archived" ? " Its Block is also archived." : ""} Existing Experiences and invitations are unchanged; review any future meetings.`;
      });
    } else if (currentConfirmation.kind === "remove") {
      const member = assignments.find((assignment) => assignment.assignmentId === currentConfirmation.assignmentId && assignment.memberId === currentConfirmation.memberId && assignment.circleId === circle.id);
      if (!member) { setConfirmation(null); return; }
      if (lastSeatIssue(circle)) return;
      await change(circle.id, async () => {
        const result = await request<{ assignment: { circleId: string; circleStatus: OpsCircleSummary["status"]; blockId: string | null; blockStatus: OpsCircleSummary["blockStatus"] } }>("/api/ops/circle-assignments", "PATCH", { memberId: member.memberId, circleId: circle.id, assignmentId: member.assignmentId, ...(lastSeatChoice ? { lastSeatChoice, ...(lastSeatChoice === "replace" ? { replacementMemberId } : {}) } : {}) });
        if (!result.assignment || result.assignment.circleId !== circle.id || !["active", "forming", "vacant", "archived", "completed"].includes(result.assignment.circleStatus)) throw new Error("The response could not be verified. Refresh the roster before making another change.");
        setRefreshingRoster(true);
        return `${member.name} removed from ${circle.name}. Their account and history are unchanged.${result.assignment.circleStatus === "archived" ? " The empty Circle is now archived." : ""}${result.assignment.blockStatus === "archived" ? " Its Block is also archived." : ""} Connected Calendar changes are queued; check affected Experiences for their sync status.`;
      });
    }
  }

  async function createCircle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = circleName.trim();
    if (name.length < 2) return;
    if (adminChoices && !name.toUpperCase().startsWith(adminChoices.initial)) {
      setNotices(current => ({ ...current, create: { error: true, text: `The next Circle name must start with ${adminChoices.initial}.` } }));
      return;
    }
    await change("create", async () => {
      const result = await request<{ circle: OpsCircleSummary }>("/api/ops/circles", "POST", { name });
      if (!result.circle || typeof result.circle.id !== "string" || !result.circle.id || typeof result.circle.name !== "string"
        || result.circle.status !== "forming" || !Number.isInteger(result.circle.capacity) || result.circle.capacity < 1
        || result.circle.activeMembers !== 0) throw new Error("The response could not be verified. Refresh to confirm whether the Circle was created before repeating this action.");
      setCircles((current) => [...current, { ...result.circle, resources: result.circle.resources ?? [], shaper: result.circle.shaper ?? null }]);
      setOpenCircleId(result.circle.id);
      setCircleName("");
      setCreateOpen(false);
      router.push(`/ops/circles?circleId=${encodeURIComponent(result.circle.id)}`, { scroll: false });
      return `${result.circle.name} created. Add its first member, then set up the Circle Supporter and meetings.`;
    });
  }

  function lastSeatIssue(source: OpsCircleSummary | undefined, moving = false) {
    if (!source || !["forming", "active"].includes(source.status)
      || assignments.filter(row => row.circleId === source.id).length > (moving ? 2 : 1)) return false;
    return !lastSeatChoice || lastSeatChoice === "replace" && !adminChoices?.affiliations.some(person =>
      person.id === replacementMemberId && !assignments.some(row => row.circleId === source.id && row.memberId === person.id));
  }

  function lastSeatOptions(source: OpsCircleSummary | undefined, member: OpsCircleMemberAssignment, moving = false) {
    if (!source || !["forming","active"].includes(source.status)) return null;
    const seats = assignments.filter(row => row.circleId === source.id);
    if (seats.length > (moving ? 2 : 1)) return null;
    return <fieldset disabled={pending} className="mt-4 grid gap-3"><legend className="font-semibold">If this leaves {source.name} empty</legend>
      <label className="text-sm">Circle decision<select aria-label="Last member decision" className={OPERATOR_FIELD_CLASS} value={lastSeatChoice}
        onChange={event => { setLastSeatChoice(event.target.value as LastSeatChoice | ""); setReplacementMemberId(""); }}>
        <option value="">Choose an action</option><option value="replace">Assign a founder or admin</option>
        <option value="vacant">{source.status === "forming" ? "Keep as a vacant draft" : "Keep vacant and inactive"}</option><option value="archive">Archive and retain history</option>
      </select></label>
      {lastSeatChoice === "replace" ? <label className="text-sm">Who stays in the Circle?<select aria-label="Replacement founder or admin" className={OPERATOR_FIELD_CLASS} value={replacementMemberId}
        onChange={event => setReplacementMemberId(event.target.value)}><option value="">Choose a person</option>
        {adminChoices?.affiliations.filter(person => person.id !== member.memberId && !seats.some(row => row.memberId === person.id)).map(person =>
          <option key={person.id} value={person.id}>{person.name}</option>)}</select></label> : null}
    </fieldset>;
  }

  function placementTools(circle: OpsCircleSummary) {
    if (!adminChoices) return null;
    const unplaced = circle.id === adminChoices.foundersCircleId ? [] : adminChoices.unplaced.filter(person =>
      !assignments.some(seat => seat.memberId === person.id && seat.assignmentKind !== "affiliation"));
    const selected = unplaced.filter(person => bulkSelection.includes(person.id));
    const affiliateChoices = adminChoices.affiliations.filter(person =>
      !assignments.some(seat => seat.memberId === person.id && seat.circleId === circle.id));
    const capacityIssue = selected.length + circle.activeMembers > circle.capacity && exceptionReason.trim().length < 10;
    return <div className="mb-4 space-y-3">
      {unplaced.length ? <details className="border-b border-current/20 pb-3">
        <summary className="min-h-11 cursor-pointer content-center font-semibold">Assign multiple members</summary>
        <p className="mt-2 text-sm text-[color:var(--operator-muted)]">Select members without a primary Circle. Shared-membership partners are placed together.</p>
        <fieldset disabled={pending}>
          <legend className="sr-only">Members to place in {circle.name}</legend>
          <label className="mt-3 flex min-h-11 items-center gap-2"><input type="checkbox" checked={selected.length === unplaced.length}
            onChange={event => setBulkSelection(event.target.checked ? unplaced.map(person => person.id) : [])} />Select all ({unplaced.length})</label>
          <div className="my-3 grid max-h-72 gap-2 overflow-y-auto sm:grid-cols-2">{unplaced.map(person => <label key={person.id} className="flex min-h-11 items-center gap-2">
            <input type="checkbox" checked={bulkSelection.includes(person.id)} onChange={event => setBulkSelection(ids =>
              event.target.checked ? [...new Set([...ids, person.id])] : ids.filter(id => id !== person.id))} />{person.name}
          </label>)}</div>
          {selected.length + circle.activeMembers >= circle.capacity ? <label className="block text-sm">Capacity exception reason<textarea className={OPERATOR_FIELD_CLASS}
            value={exceptionReason} onChange={event => setExceptionReason(event.target.value)} minLength={10} maxLength={1000}
            required={selected.length + circle.activeMembers > circle.capacity} />
            <span className="mt-2 block text-xs text-[color:var(--operator-muted)]">An included partner may add another seat. Explain any placement above capacity.</span>
          </label> : null}
        </fieldset>
        <button className={OPERATOR_BUTTON_CLASS} disabled={pending || !selected.length || capacityIssue} type="button" onClick={() => {
          if (!selected.length || capacityIssue || !available(circle)) return;
          return change(circle.id, async () => {
            const result = await request<{ assignments: Array<{ id: string; memberId: string; circleId: string; assignedAt: string; created: boolean }> }>(
              "/api/ops/circle-assignments", "POST", { circleId: circle.id, memberIds: selected.map(person => person.id), exceptionReason });
            if (!Array.isArray(result.assignments) || !selected.every(person => result.assignments.some(seat => seat.memberId === person.id))
              || result.assignments.some(seat => !seat || typeof seat.id !== "string" || !seat.id || seat.circleId !== circle.id
                || typeof seat.created !== "boolean" || !Number.isFinite(Date.parse(seat.assignedAt)))) {
              throw new Error("The response could not be verified. Refresh the Circle to confirm placement before repeating this action.");
            }
            setBulkSelection([]);
            setRefreshingRoster(true);
            return `Placed the selected members in ${circle.name}. Shared-membership partners are included. Connected Calendar changes are queued.`;
          });
        }}>Assign {selected.length || ""} to {circle.name}</button>
      </details> : null}
      {affiliateChoices.length ? <details className="border-b border-current/20 pb-3">
        <summary className="min-h-11 cursor-pointer content-center font-semibold">Add founder or admin</summary>
        <p className="mt-2 text-sm text-[color:var(--operator-muted)]">An additional seat keeps their primary Circle, including Ash, unchanged.</p>
        <fieldset disabled={pending}>
          <legend className="sr-only">Additional Circle seat</legend>
          <label className="my-3 block text-sm">Founder or administrator<select aria-label="Additional Circle seat" className={OPERATOR_FIELD_CLASS} value={affiliateId} onChange={event => setAffiliateId(event.target.value)}>
            <option value="">Choose a person</option>{affiliateChoices.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}</select></label>
          {circle.activeMembers >= circle.capacity ? <label className="block text-sm">Capacity exception reason<textarea className={OPERATOR_FIELD_CLASS}
            value={exceptionReason} onChange={event => setExceptionReason(event.target.value)} minLength={10} maxLength={1000} required /></label> : null}
        </fieldset>
        <button className={OPERATOR_BUTTON_CLASS} disabled={pending || !affiliateChoices.some(person => person.id === affiliateId)
          || circle.activeMembers >= circle.capacity && exceptionReason.trim().length < 10} type="button" onClick={() => {
          if (!available(circle) || !affiliateChoices.some(person => person.id === affiliateId)
            || circle.activeMembers >= circle.capacity && exceptionReason.trim().length < 10) return;
          return change(circle.id, async () => {
            const result = await request<{ seat: { id: string; created: boolean } }>("/api/ops/circle-assignments", "POST", {
              circleId: circle.id, memberId: affiliateId, kind: "affiliation", exceptionReason });
            if (!result.seat || typeof result.seat.id !== "string" || !result.seat.id || typeof result.seat.created !== "boolean") {
              throw new Error("The response could not be verified. Refresh the Circle to confirm the additional seat before repeating this action.");
            }
            setAffiliateId("");
            setRefreshingRoster(true);
            return `Additional seat saved in ${circle.name}. Their primary Circle is unchanged. Connected Calendar changes are queued.`;
          });
        }}>Add to {circle.name}</button>
      </details> : null}
    </div>;
  }

  function confirmPanel(circle: OpsCircleSummary, member?: OpsCircleMemberAssignment) {
    if (!confirmation || confirmation.circleId !== circle.id) return null;
    if (confirmation.kind === "move") {
      if (!member || member.assignmentId !== confirmation.assignmentId) return null;
      const source = circles.find((item) => item.id === member.circleId);
      const destination = circles.find((item) => item.id === confirmation.toCircleId);
      const destinations = circles.filter((item) => item.id !== member.circleId && item.id !== adminChoices?.foundersCircleId && available(item));
      const issue = transferIssue(member);
      const requestsCapacityReview = Boolean(destination && (destination.activeMembers >= destination.capacity
        || destination.activeMembers === destination.capacity - 1 && exceptionReason.trim()));
      return <div className="operator-emphasis mt-3 rounded-none p-4" data-operator-tone="info" role="group" aria-label={`Move ${member.name} to another Circle`}>
        <p className="text-sm">Move <strong>{member.name}</strong> from <strong>{source?.name ?? "their Circle"}</strong>.</p>
        <p className="mt-2 text-sm text-[color:var(--operator-muted)]">Shared-membership partners move together. Both must meet placement requirements.</p>
        {issue ? <p className="mt-2 text-sm text-[var(--operator-danger)]">{issue} <Link className="underline" href={`/ops/members/${encodeURIComponent(member.memberId)}#membership`}>Review membership</Link></p> : destinations.length ? <>
          <label className="mt-3 block"><span className={OPERATOR_LABEL_TEXT_CLASS}>Move to</span><select ref={destinationFieldRef} className={`${OPERATOR_FIELD_CLASS} mt-2`} aria-label={`New Circle for ${member.name}`} value={confirmation.toCircleId} disabled={pending} onChange={(event) => { setExceptionReason(""); setConfirmation({ ...confirmation, toCircleId: event.target.value }); }}>
            <option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="">Choose a Circle</option>{destinations.map((item) => <option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" key={item.id} value={item.id}>{item.name} · {item.activeMembers} {item.activeMembers === 1 ? "person" : "people"} · capacity {item.capacity} · {item.status}</option>)}
          </select></label>
          <p className="mt-3 text-xs leading-relaxed text-[color:var(--operator-muted)]">Above the Circle’s capacity, an administrator reviews the exception before the move.</p>
        </> : <p className="mt-3 text-sm">No other Circles have an open place. <Link href="/ops/circles#create-circle" className="underline" onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          setOpenCircleId(undefined);
          setConfirmation(null);
          setCreateOpen(true);
          router.replace("/ops/circles#create-circle", { scroll: false });
        }}>Create a Circle</Link> first.</p>}
        {destination?.status === "forming" && <p className="mt-2 text-sm text-[var(--operator-muted)]">Activate this Circle when it is ready. Members can enter the room once their placement is revealed.</p>}
        {lastSeatOptions(source,member,true)}
        {destination && destination.activeMembers >= destination.capacity - 1 ? <label className="mt-3 block text-sm">{destination.activeMembers === destination.capacity - 1 ? "Capacity review reason · for moving a couple (optional for one person)" : "Exception reason"}<textarea className={`${OPERATOR_FIELD_CLASS} mt-2`} value={exceptionReason} onChange={event => setExceptionReason(event.target.value)} minLength={10} maxLength={1000} required={destination.activeMembers >= destination.capacity} placeholder="Why is this placement appropriate above the configured capacity?" />{destination.activeMembers === destination.capacity - 1 ? <span className="mt-2 block text-xs text-[color:var(--operator-muted)]">A couple would exceed this Circle’s capacity. Add a reason to request review; leave blank when moving one person.</span> : null}</label> : null}
        <div className="mt-3 flex flex-wrap gap-2"><button className={OPERATOR_BUTTON_CLASS} disabled={pending || !!issue || !destination || !available(destination) || destination.id === member.circleId || !requestsCapacityReview && lastSeatIssue(source, true)} onClick={() => confirmChange(circle)} type="button">{pending ? "Saving…" : requestsCapacityReview ? "Request exception" : "Confirm move"}</button><button className={OPERATOR_BUTTON_CLASS} disabled={pending} onClick={() => setConfirmation(null)} type="button">Cancel</button></div>
      </div>;
    }
    if (confirmation.kind === "delete" || confirmation.kind === "archive") {
      if (member) return null;
      const deleting = confirmation.kind === "delete";
      return <div className="operator-emphasis mt-4 rounded-none p-4" data-operator-tone="error" role="group" aria-label={deleting ? "Confirm Circle deletion" : "Confirm Circle archive"}>
        <p className="text-sm leading-relaxed">{deleting ? <>Permanently delete <strong>{circle.name}</strong>? Only an unused Circle can be deleted. If it has a history, archive it instead. This cannot be undone.</> : <>Archive <strong>{circle.name}</strong>? It will stop accepting members and cannot be reopened. Its records and history stay intact. Existing events and invitations will not be cancelled.{circle.blockStatus === "active" ? " Its Block may also be archived if fewer than two Circles remain." : ""}</>}</p>
        <label className="mt-3 block"><span className={OPERATOR_LABEL_TEXT_CLASS}>Type {circle.name} to confirm</span><input ref={confirmationFieldRef} className={`${OPERATOR_FIELD_CLASS} mt-2`} aria-label="Circle name to confirm" value={confirmationName} onChange={(event) => setConfirmationName(event.target.value)} autoComplete="off" disabled={pending} /></label>
        <div className="mt-3 flex flex-wrap gap-2"><button className={OPERATOR_BUTTON_CLASS} disabled={pending || circle.activeMembers > 0 || confirmationName.trim() !== circle.name} onClick={() => confirmChange(circle)} type="button">{pending ? "Saving…" : deleting ? "Permanently delete Circle" : "Confirm archive"}</button><button className={OPERATOR_BUTTON_CLASS} disabled={pending} onClick={() => setConfirmation(null)} type="button">Cancel</button></div>
        {notice("circle-removal")}
      </div>;
    }
    if (confirmation.kind === "remove" && (!member || member.assignmentId !== confirmation.assignmentId)) return null;
    if (confirmation.kind === "activate" && member) return null;
    return <div className="operator-emphasis mt-3 rounded-none p-4" data-operator-tone="wait" role="group" aria-label={confirmation.kind === "remove" ? "Confirm member removal" : "Confirm Circle activation"}>
      <p className="text-sm leading-relaxed">{confirmation.kind === "remove" ? <>Remove <strong>{member?.name}</strong> from <strong>{circle.name}</strong>? Their account and history stay intact.</> : <>Activate <strong>{circle.name}</strong> for all its members?</>}</p>
      {confirmation.kind === "remove" && member ? lastSeatOptions(circle,member) : null}
      <div className="mt-3 flex flex-wrap gap-2"><button className={OPERATOR_BUTTON_CLASS} disabled={pending || confirmation.kind === "remove" && lastSeatIssue(circle)} onClick={() => confirmChange(circle)} type="button">{pending ? "Saving…" : confirmation.kind === "remove" ? "Confirm removal" : "Confirm activation"}</button><button className={OPERATOR_BUTTON_CLASS} disabled={pending} onClick={() => setConfirmation(null)} type="button">Cancel</button></div>
    </div>;
  }

  return (
    <div className="grid gap-3">
      {refreshingRoster ? <p role="status" className="text-sm">Refreshing the saved Circle roster…</p> : null}
      <CirclePlacementReviewQueue preview={preview} affiliates={adminChoices?.affiliations} seats={assignments} />
      <div className="operator-record-header flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="flex items-baseline gap-3"><h2 className="operator-page-heading">Circles</h2><p className="text-xs text-[color:var(--operator-muted)]">{circles.length} total</p></div>
        <button ref={createButtonRef} className={OPERATOR_BUTTON_CLASS} type="button" aria-expanded={createOpen} aria-controls="create-circle" disabled={pending} onClick={() => createOpen ? closeCreation() : setCreateOpen(true)}>+ Create a Circle</button>
      </div>
      <section id="create-circle" aria-labelledby="create-circle-heading" hidden={!createOpen} className="scroll-mt-28 operator-bento-card">
        <h2 id="create-circle-heading" className="operator-record-title">New Circle</h2>
        <p className="mt-2 text-sm text-[color:var(--operator-muted)]">The recommended range is 7–13 people, including the Circle Supporter. Libby receives a work task when an active Circle falls outside that range.</p>
        {adminChoices ? <p className="mt-2 text-sm">The next Circle starts with <strong>{adminChoices.initial}</strong>. Choose an earth-inspired name.</p> : null}
        <form onSubmit={createCircle} className="mt-4 flex flex-wrap items-end gap-3"><label className="min-w-0 flex-1"><span className={OPERATOR_LABEL_TEXT_CLASS}>Circle name</span><input ref={createNameRef} className={`${OPERATOR_FIELD_CLASS} mt-2`} name="name" minLength={2} maxLength={80} required placeholder={adminChoices?.initial ? `${adminChoices.initial}…` : "Circle name"} value={circleName} onChange={(event) => setCircleName(event.target.value)} disabled={pending} /></label><button className={OPERATOR_BUTTON_CLASS} disabled={pending} type="submit">Create Circle</button><button className={OPERATOR_BUTTON_CLASS} disabled={pending} type="button" onClick={closeCreation}>Cancel</button></form>
      </section>
      {notice("create")}
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <label><span className={OPERATOR_LABEL_TEXT_CLASS}>Find a Circle</span><input className={`${OPERATOR_FIELD_CLASS} mt-2`} type="search" placeholder="Circle, Circle Supporter, or Block" value={circleQuery} onChange={(event) => setCircleQuery(event.target.value)} /></label>
        <label><span className={OPERATOR_LABEL_TEXT_CLASS}>Show</span><select className={`${OPERATOR_FIELD_CLASS} mt-2`} value={circleFilter} onChange={(event) => setCircleFilter(event.target.value)}><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="current">Current Circles</option><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="active">Active</option><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="forming">Forming</option><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="completed">Completed</option><option value="vacant">Vacant</option><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="archived">Archived</option><option className="bg-[var(--operator-surface)] text-[color:var(--operator-ink)]" value="all">All Circles</option></select></label>
      </div>
      {!confirmation || (confirmation.kind !== "delete" && confirmation.kind !== "archive") ? notice("circle-removal") : null}
      <section id="assign-member" className="scroll-mt-28" aria-label="Circles and members">
        {initialMemberId ? <p className="operator-glass mb-4 rounded-none p-4 text-sm leading-relaxed">
          {initialMember ? <>For <strong>{initialMember.name}</strong>, choose a Circle and select Manage Circle.{getCirclePlacementIssue(initialMember) ? ` ${getCirclePlacementIssue(initialMember)}` : ""} <Link className="underline underline-offset-4" href={`/ops/members/${encodeURIComponent(initialMember.memberId)}`}>Back to member</Link></> : memberCircle ? "This member’s Circle is open." : "The selected member is unavailable. Search for a member inside a Circle, or review their member record."}
        </p> : null}
        <span id="activate-circle" className="block scroll-mt-28" />
        <div id="circle-grid" className="grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {circles.length === 0 ? <p className="col-span-full py-8 text-[color:var(--operator-muted)]">No Circles yet. Use Create a Circle above to get started.</p> : !visibleCircles.length ? <p className="col-span-full py-4 text-sm text-[color:var(--operator-muted)]" role="status">No Circles match. Try another name or choose All Circles.</p> : visibleCircles.map((circle) => {
            const open = openCircleId === circle.id;
            return <article id={`circle-${circle.id}`} key={circle.id} className={`operator-bento-card flex min-w-0 scroll-mt-28 flex-col ${open ? "ring-1 ring-inset ring-[var(--operator-focus)]" : ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-2"><StateLabel state={circle.status} />{circle.blockName ? <p className="text-xs text-[color:var(--operator-muted)]">{circle.blockName}</p> : null}</div>
              <h2 className="mt-2 break-words text-xl font-semibold leading-tight">{circle.name}</h2>
              <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm text-[color:var(--operator-muted)]"><span className="text-2xl font-semibold tracking-tight text-[color:var(--operator-ink)]">{circle.activeMembers}</span> {circle.activeMembers === 1 ? "person" : "people"} · capacity {circle.capacity}</p>
                <p className="text-xs text-[color:var(--operator-muted)]">{circle.activeMembers < 7 ? "Below recommended range" : circle.activeMembers > 13 ? "Above recommended range" : "Recommended range 7–13"}</p>
              </div>
              <p className="mt-2 break-words text-sm text-[color:var(--operator-muted)]">Circle Supporter: {circle.shaper?.name ?? "Not assigned"}</p>
              <div className="mt-auto flex flex-wrap items-center gap-2 pt-2">
                <button id={`manage-${circle.id}`} className={OPERATOR_BUTTON_CLASS} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? `roster-${circle.id}` : undefined} aria-label={`Manage Circle — ${circle.name}`} disabled={pending} onClick={() => openWorkspace(circle.id)} type="button">Manage Circle<span aria-hidden="true" className="ml-3">↗</span></button>
              </div>
            </article>;
          })}
        </div>
      </section>
      {circles.filter((circle) => circle.id === openCircleId).map((circle) => {
        const roster = assignments.filter((assignment) => assignment.circleId === circle.id);
        const open = openCircleId === circle.id;
        return <OperatorDialog key={circle.id} open={open} title={circle.name} context={<StateLabel state={circle.status} />} pending={pending} returnFocusId={`manage-${circle.id}`} onClose={closeWorkspace}>
          <section id={`roster-${circle.id}`} aria-label={`${circle.name} management`} data-operator-dirty={confirmation ? "true" : undefined} className="min-w-0">
              {initialCircleId !== circle.id ? <p role="status" className="mb-4 text-sm text-[color:var(--operator-muted)]">Loading Circle controls…</p> : null}
              <fieldset disabled={initialCircleId !== circle.id} className="min-w-0">
                {initialCircleId === circle.id && shaper ? <section className="mb-3" aria-label={`${circle.name} Circle Supporter`}>{shaper}</section> : <p className="mb-3 text-sm">Circle Supporter: {circle.shaper?.name ?? "Not assigned"}</p>}
                <details className="operator-glass mb-4 rounded-none p-4"><summary className="min-h-11 cursor-pointer content-center font-semibold">Circle story</summary><form className="mt-3 space-y-3" onSubmit={event => {
                  event.preventDefault(); const story = String(new FormData(event.currentTarget).get("story") ?? "");
                  void change(circle.id, async () => { await request("/api/ops/circle-story", "POST", { circleId: circle.id, story }); setCircles(current => current.map(item => item.id === circle.id ? { ...item, story } : item)); return "Circle story saved."; });
                }}><p className="text-xs text-[color:var(--operator-muted)]">A short introduction shown in the Circle home after its reveal.</p><textarea name="story" aria-label="Circle story" className={OPERATOR_FIELD_CLASS} defaultValue={circle.story ?? ""} maxLength={2000} rows={4} disabled={pending} /><button type="submit" className={OPERATOR_BUTTON_CLASS} disabled={pending}>Save story</button></form></details>
                <div className="grid gap-3">
                  <div><h3 className="mb-3 flex items-baseline gap-3"><span className={OPERATOR_LABEL_TEXT_CLASS}>Members</span><span className="text-sm text-[color:var(--operator-muted)]">{circle.activeMembers} {circle.activeMembers === 1 ? "person" : "people"} · capacity {circle.capacity}</span></h3>
                    {roster.length ? <ul className="grid gap-x-5 gap-y-1 md:grid-cols-2">{roster.map((member) => <li key={member.assignmentId} className="min-w-0 py-2"><div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-3"><OperatorMemberAvatar memberId={member.memberId} className="h-10 w-10" /><div className="min-w-0"><Link className="text-sm font-semibold underline decoration-[color:var(--operator-ink)]/20 underline-offset-4" href={`/ops/members/${encodeURIComponent(member.memberId)}`}>{member.name}</Link><p className="truncate text-xs text-[color:var(--operator-muted)]">{member.email}{member.assignmentKind === "affiliation" ? " · Additional Circle" : ""}</p></div></div>
                      <div className="flex shrink-0 flex-wrap justify-end gap-3">
                        <button type="button" className={OPERATOR_BUTTON_CLASS} disabled={pending || member.assignmentKind === "affiliation"} aria-label={`Move ${member.name} from ${circle.name}`} onClick={() => beginMove(member, circle.id)}>Move</button>
                        <button type="button" className={OPERATOR_BUTTON_CLASS} disabled={pending} aria-label={`Remove ${member.name} from ${circle.name}`} onClick={() => setConfirmation({ kind: "remove", circleId: circle.id, memberId: member.memberId, assignmentId: member.assignmentId })}>Remove</button>
                      </div>
                    </div>{confirmPanel(circle, member)}</li>)}</ul> : <p className="text-sm text-[color:var(--operator-muted)]">No members yet. Add the first person here.</p>}
                  </div>
                  <section id={`member-search-${circle.id}`} aria-labelledby={`member-search-heading-${circle.id}`} className="operator-glass scroll-mt-4 rounded-none p-4"><h3 id={`member-search-heading-${circle.id}`} className="font-semibold">Add members</h3><div className="mt-3">
                    {available(circle) ? <>
                      {placementTools(circle)}
                      {circle.id !== adminChoices?.foundersCircleId && <>
                      <p className="mb-4 text-sm leading-relaxed text-[color:var(--operator-muted)]">Shared-membership partners are placed together. Both must meet placement requirements.</p>
                      <form action={`/ops/circles#member-search-${circle.id}`} method="get" className="mb-4 flex flex-wrap gap-2">
                        <input type="hidden" name="circleId" value={circle.id} />
                        <label className="min-w-0 flex-1"><span className="sr-only">Find a member for {circle.name}</span><input className={OPERATOR_FIELD_CLASS} defaultValue={memberQuery} name="memberQuery" placeholder="Search name or email" type="search" maxLength={120} disabled={pending} /></label>
                        <button className={OPERATOR_BUTTON_CLASS} type="submit" disabled={pending}>Search</button>
                      </form>
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[color:var(--operator-muted)]">
                        <p role="status">{memberQuery ? `${candidateTotal} ${candidateTotal === 1 ? "match" : "matches"} for “${memberQuery}”` : "Members without a Circle"}{pinnedMemberId ? " · Selected member also shown" : ""}</p>
                        {memberQuery ? <Link className="underline underline-offset-4" href={searchHref(circle.id, 1, "")}>Clear search</Link> : null}
                      </div>
                      {circle.activeMembers >= circle.capacity - 1 ? <label className="mb-4 block text-sm">{circle.activeMembers === circle.capacity - 1 ? "Capacity review reason · for placing a couple (optional for one person)" : "Exception reason"}<textarea className={`${OPERATOR_FIELD_CLASS} mt-2`} value={exceptionReason} onChange={event => setExceptionReason(event.target.value)} minLength={10} maxLength={1000} required={circle.activeMembers >= circle.capacity} placeholder="Explain why this placement should exceed the configured capacity. An Administrator will review it." />{circle.activeMembers === circle.capacity - 1 ? <span className="mt-2 block text-xs text-[color:var(--operator-muted)]">A couple would exceed this Circle’s capacity. Add a reason to request review; leave blank when placing one person.</span> : null}</label> : null}
                      <ul aria-label={`Member results for ${circle.name}`} className="grid gap-3">
                        {candidates.map((member) => {
                          const issue = placementIssue(member);
                          const assignment = assignments.find((item) => item.memberId === member.memberId && item.assignmentKind !== "affiliation");
                          return <li key={member.memberId} className="operator-glass rounded-none p-3">
                            {member.memberId === pinnedMemberId ? <p className="mb-2 text-xs font-semibold text-[color:var(--operator-muted)]">Selected from member profile</p> : null}
                            <form aria-label={`Add ${member.name} to ${circle.name}`} data-member-id={member.memberId} onSubmit={(event) => addMember(event, circle, member.memberId)} className="flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-center">
                              <div className="flex min-w-0 flex-1 items-center gap-3"><OperatorMemberAvatar memberId={member.memberId} className="h-10 w-10" /><div className="min-w-0"><Link className="text-sm font-semibold underline decoration-[color:var(--operator-ink)]/20 underline-offset-4" href={`/ops/members/${encodeURIComponent(member.memberId)}`}>{member.name}</Link><p className="break-all text-xs text-[color:var(--operator-muted)]">{member.email}</p></div></div>
                              {assignment && assignment.circleId !== circle.id ? <button className={`${OPERATOR_BUTTON_CLASS} shrink-0`} type="button" disabled={pending} aria-label={`Move ${member.name} to ${circle.name}`} onClick={() => beginMove(assignment, circle.id, circle.id)}>Move here</button> : <button className={`${OPERATOR_BUTTON_CLASS} shrink-0`} type="submit" disabled={pending || !!issue} aria-label={`Add ${member.name} to ${circle.name}`}>{pending ? "Saving…" : assignment?.circleId === circle.id ? "In this Circle" : circle.activeMembers >= circle.capacity || circle.activeMembers === circle.capacity - 1 && exceptionReason.trim() ? "Request exception" : "Approve placement"}</button>}
                            </form>
                            {!issue ? <CirclePlacementRecommendations memberId={member.memberId} preview={preview} previewCircles={circles} /> : null}
                            {issue ? <div className="mt-2 text-xs leading-relaxed text-[color:var(--operator-muted)]"><p>{issue}</p>{assignment ? assignment.circleId !== circle.id ? <Link className="mt-1 inline-flex min-h-11 items-center underline underline-offset-4" href={searchHref(assignment.circleId)}>Open their Circle →</Link> : null : <Link className="mt-1 inline-flex min-h-11 items-center font-semibold underline underline-offset-4" href={`/ops/members/${encodeURIComponent(member.memberId)}#membership`}>Review membership →</Link>}</div> : null}
                            {assignment && assignment.circleId !== circle.id ? confirmPanel(circle, assignment) : null}
                          </li>;
                        })}
                      </ul>
                      {!candidates.length ? <p className="py-2 text-sm leading-relaxed text-[color:var(--operator-muted)]">{memberQuery ? "No members match this search. Try their name or email, or check the member directory." : "No members are ready to add here. Search by name to check someone’s status, or allow a new member email."} <Link className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4" href="/ops/members">Go to Members →</Link></p> : null}
                      {candidatePageCount > 1 ? <nav aria-label={`Member result pages for ${circle.name}`} className="mt-4 flex items-center justify-between gap-3 text-sm"><span>Page {candidatePage} of {candidatePageCount}</span><div className="flex gap-3">{candidatePage > 1 ? <Link className={SECONDARY} href={searchHref(circle.id, candidatePage - 1)}>Previous members</Link> : null}{candidatePage < candidatePageCount ? <Link className={SECONDARY} href={searchHref(circle.id, candidatePage + 1)}>Next members</Link> : null}</div></nav> : candidateTotal > candidates.length ? <p className="mt-3 text-xs text-[color:var(--operator-muted)]">Search by name or email to find people beyond these first results.</p> : null}
                      </>}
                    </> : <p className="text-sm text-[color:var(--operator-muted)]">This Circle is closed to new members.</p>}
                  </div></section>
                </div>
                {circle.status === "forming" ? <div className="mt-4 flex flex-wrap items-center justify-between gap-3"><p className="max-w-2xl text-sm text-[color:var(--operator-muted)]">{circle.activeMembers ? "Activate this Circle now. You can schedule meetings later. Members can enter the room once their placement is revealed." : "Add the first member before activating this Circle."}</p><button className={OPERATOR_BUTTON_CLASS} type="button" disabled={pending || !circle.activeMembers} onClick={() => setConfirmation({ kind: "activate", circleId: circle.id })}>Activate {circle.name}</button></div> : null}
                {confirmation?.kind === "activate" ? confirmPanel(circle) : null}
                {notice(circle.id)}
                {initialCircleId === circle.id && communications ? <section id="circle-communications" aria-label={`${circle.name} chat and meetings`} className="mt-3 scroll-mt-4">{communications}</section> : null}
                {open && initialCircleId === circle.id ? <section id="circle-resources" aria-label={`${circle.name} resources`} className="mt-3 scroll-mt-4">{children}</section> : open && initialCircleId !== circle.id && ["forming", "active", "vacant"].includes(circle.status) ? <Link className={SECONDARY} href={`/ops/circles?circleId=${encodeURIComponent(circle.id)}`}>Load Circle Supporter, meetings & resources →</Link> : null}
              </fieldset>
              <fieldset disabled={initialCircleId !== circle.id} className="mt-5 min-w-0">
                <div className="flex flex-wrap items-center gap-x-3">
                  {circle.status !== "archived" ? <button className={OPERATOR_BUTTON_CLASS} type="button" disabled={pending || circle.activeMembers > 0} aria-label={`Archive ${circle.name}`} onClick={() => { setConfirmationName(""); setNotices((current) => ({ ...current, "circle-removal": null })); setConfirmation({ kind: "archive", circleId: circle.id }); }}>Archive Circle</button> : null}
                  {circle.status === "forming" ? <button className={OPERATOR_BUTTON_CLASS} type="button" disabled={pending || circle.activeMembers > 0} aria-label={`Delete ${circle.name}`} onClick={() => { setConfirmationName(""); setNotices((current) => ({ ...current, "circle-removal": null })); setConfirmation({ kind: "delete", circleId: circle.id }); }}>Delete Circle</button> : null}
                  <p className="text-xs text-[color:var(--operator-muted)]">{circle.status === "archived" ? "Archived. History retained." : circle.activeMembers > 0 ? "Move members out before archiving or deleting." : circle.status === "forming" ? "Archive keeps history. Delete is for unused Circles only." : "Archive this Circle to keep its history."}</p>
                </div>
                {confirmation?.kind === "delete" || confirmation?.kind === "archive" ? confirmPanel(circle) : null}
              </fieldset>
            </section>
          </OperatorDialog>;
          })}
    </div>
  );
}
