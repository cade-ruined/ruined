"use client";

import { OPERATOR_BUTTON_CLASS, OPERATOR_FIELD_CLASS } from "@/components/platform/operatorStyles";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Review = { id: string; memberId: string; memberName: string; circleId: string; circleName: string; reason: string; previousAssignmentId: string | null; fromCircleId: string | null };
type LastSeatDecision = { choice: "" | "replace" | "vacant" | "archive"; replacement: string };

export default function CirclePlacementReviewQueue({ preview = false, affiliates = [], seats = [] }: {
  preview?: boolean;
  affiliates?: Array<{ id: string; name: string }>;
  seats?: Array<{ circleId: string; memberId: string }>;
}) {
  const router = useRouter();
  const [items, setItems] = useState<Review[]>([]);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [decisions, setDecisions] = useState<Record<string, LastSeatDecision>>({});
  function setDecision(id: string, change: Partial<LastSeatDecision>) {
    setDecisions(prior => ({ ...prior, [id]: { ...(prior[id] ?? { choice: "", replacement: "" }), ...change } }));
  }
  function mayEmptyCircle(item: Review) {
    return Boolean(item.fromCircleId && seats.filter(seat => seat.circleId === item.fromCircleId).length <= 2);
  }
  function replacementChoices(item: Review) {
    return affiliates.filter(person => person.id !== item.memberId && !seats.some(seat => seat.circleId === item.fromCircleId && seat.memberId === person.id));
  }
  function decisionRequired(item: Review) {
    const decision = decisions[item.id];
    return mayEmptyCircle(item) && (!decision?.choice || decision.choice === "replace" && !replacementChoices(item).some(person => person.id === decision.replacement));
  }
  useEffect(() => {
    if (preview) return;
    let active = true;
    fetch("/api/ops/circle-placement-reviews", { cache: "no-store" }).then(async response => {
      const result = await response.json();
      if (!response.ok || !Array.isArray(result.reviews)) throw new Error(result.error ?? "Exception requests unavailable.");
      if (active) setItems(result.reviews);
    }).catch(error => { if (active) setNotice(error.message || "Exception requests unavailable."); });
    return () => { active = false; };
  }, [preview]);

  async function review(item: Review, approve: boolean) {
    if (preview || inFlight.current || approve && decisionRequired(item)) return;
    inFlight.current = true;
    setBusy(true);
    setNotice("");
    try {
      const decision = decisions[item.id];
      const response = await fetch(approve ? item.previousAssignmentId ? "/api/ops/circle-transfers" : "/api/ops/circle-assignments" : "/api/ops/circle-placement-reviews", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(approve ? {
          memberId: item.memberId, circleId: item.circleId, toCircleId: item.circleId, fromCircleId: item.fromCircleId,
          assignmentId: item.previousAssignmentId, reviewId: item.id, exceptionReason: item.reason,
          ...(decision?.choice ? { lastSeatChoice: decision.choice, ...(decision.choice === "replace" ? { replacementMemberId: decision.replacement } : {}) } : {}),
        } : { action: "decline", reviewId: item.id }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Review could not be saved.");
      setItems(current => current.filter(value => value.id !== item.id));
      setNotice(approve ? "Exception approved and placement saved." : "Exception declined.");
      router.refresh();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Review could not be saved.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <details className={`rounded-none p-4 ${items.length ? "operator-emphasis" : "operator-glass"}`} data-operator-tone={items.length ? "wait" : undefined} open={items.length > 0}>
    <summary className="min-h-11 cursor-pointer content-center font-semibold">Placement exceptions{items.length ? ` · ${items.length}` : ""}</summary>
    <p className="mb-4 text-sm text-[color:var(--operator-muted)]">Administrators can request, approve, or decline an exception before anyone is placed.</p>
    {items.map(item => <article className="border-t border-[color:var(--operator-ink)]/10 py-4" key={item.id}>
      <p className="text-sm font-semibold">{item.memberName} → {item.circleName}</p>
      <p className="mt-2 whitespace-pre-wrap text-sm">{item.reason}</p>
      {mayEmptyCircle(item) ? <fieldset disabled={busy} className="mt-3 grid gap-2">
        <legend>If this move leaves the previous Circle empty</legend>
        <select aria-label={`Last member decision for ${item.memberName}`} className={OPERATOR_FIELD_CLASS} value={decisions[item.id]?.choice ?? ""}
          onChange={event => setDecision(item.id, { choice: event.target.value as LastSeatDecision["choice"], replacement: "" })}>
          <option value="">Choose an action</option><option value="replace">Assign a founder or admin</option>
          <option value="vacant">Keep vacant and inactive</option><option value="archive">Archive and retain history</option>
        </select>
        {decisions[item.id]?.choice === "replace" ? <select aria-label={`Replacement founder or admin for ${item.memberName}`} className={OPERATOR_FIELD_CLASS}
          value={decisions[item.id]?.replacement} onChange={event => setDecision(item.id, { replacement: event.target.value })}>
          <option value="">Choose a person</option>{replacementChoices(item).map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select> : null}
      </fieldset> : null}
      <div className="mt-3 flex flex-wrap gap-3">
        <button className={OPERATOR_BUTTON_CLASS} disabled={busy || decisionRequired(item)} onClick={() => review(item, true)}>Approve and place</button>
        <button className={OPERATOR_BUTTON_CLASS} disabled={busy} onClick={() => review(item, false)}>Decline</button>
      </div>
    </article>)}
    {!items.length ? <p className="text-sm text-[color:var(--operator-muted)]">No pending requests.</p> : null}
    {notice ? <p className="mt-3 text-sm" role="status">{notice}</p> : null}
  </details>;
}
