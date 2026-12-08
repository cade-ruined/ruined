"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { OPERATOR_BUTTON_CLASS } from "@/components/platform/operatorStyles";
import type { OpsMemberCalendarInvitations } from "@/lib/platform/ops-member-calendar-invitations";

type Invitation = OpsMemberCalendarInvitations["invitations"][number];
function date(value: string, timeZone: string) {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone }).format(new Date(value));
}
function status(item: Invitation) {
  if (item.calendarStatus === "cancelled") return "Call cancelled";
  if (item.outcome === "applied") return item.action === "remove" ? "Removal accepted by Google" : "Invitation accepted by Google";
  if (item.outcome === "failed") return "Invitation update failed";
  if (item.outcome === "requested") return "Requested — not yet confirmed";
  if (item.outcome === "skipped") return "Invitation update skipped";
  if (Date.parse(item.invitationOpensAt) > Date.now()) return "Invitation window has not opened";
  return "No Google acceptance recorded";
}

export default function OperatorMemberCalendarInvitations({ memberId, preview = false }: { memberId: string; preview?: boolean }) {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<OpsMemberCalendarInvitations | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open || preview) return;
    const controller = new AbortController();
    setError(""); setReport(null);
    fetch(`/api/ops/members/${encodeURIComponent(memberId)}/calendar-invitations`, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        const data = await response.json();
        if (!response.ok || !Array.isArray(data.invitations)) throw new Error(data.error || "Calendar invitation records could not be loaded.");
        if (!controller.signal.aborted) setReport(data);
      }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Calendar invitation records could not be loaded."); });
    return () => controller.abort();
  }, [memberId, open, preview, retry]);

  return <details id="calendar-invitations" className="operator-bento-card mt-4 scroll-mt-36" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer content-center text-sm font-semibold">Calendar invitations</summary>
    <p className="mt-2 text-sm leading-relaxed text-[color:var(--operator-muted)]">Google Calendar invitations are separate from Ruined emails and texts. These records show Google’s last recorded response, not inbox delivery or a live guest-list check. Open the event in the organizer’s calendar to check the current guest list and RSVP.</p>
    {preview ? <p className="mt-3 text-sm">This member’s invitation history will appear here.</p> : error ? <div className="mt-3" role="alert"><p className="text-sm text-[var(--operator-danger)]">{error}</p><button className={OPERATOR_BUTTON_CLASS} type="button" onClick={() => setRetry(value => value + 1)}>Try again</button></div> : !report ? <p className="mt-3 text-sm" role="status">Loading calendar invitations…</p> : <>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-[color:var(--operator-muted)]">Recent invitations and registered calls · past and next 90 days</p><button className={OPERATOR_BUTTON_CLASS} type="button" onClick={() => setRetry(value => value + 1)}>Refresh records</button></div>
      {report.invitations.length ? <ul className="mt-3 divide-y divide-[color:var(--operator-line)]">{report.invitations.map(item => <li className="py-4 text-sm" key={item.experienceId}>
        <Link className="font-semibold underline underline-offset-4" href={`/ops/experiences/${encodeURIComponent(item.experienceId)}#experience-calendar`}>{item.title} ↗</Link>
        <p className="mt-1 text-xs text-[color:var(--operator-muted)]">{date(item.startsAt, item.timeZone)}</p>
        <p className="mt-2 font-medium">{status(item)}</p>
        {item.recipientEmail ? <p className="mt-1 break-all">To: {item.recipientEmail}</p> : null}
        {item.recordedAt ? <p className="mt-1 text-xs text-[color:var(--operator-muted)]">Recorded {date(item.recordedAt, item.timeZone)}</p> : <p className="mt-1 text-xs text-[color:var(--operator-muted)]">New eligible invitations begin {date(item.invitationOpensAt, item.timeZone)}.</p>}
        {item.responseStatus && item.responseStatus !== "unknown" ? <p className="mt-1 text-xs">Last recorded RSVP: {item.responseStatus === "needs_action" ? "Not answered" : item.responseStatus}.</p> : null}
        {item.calendarStatus?.startsWith("pending_") ? <p className="mt-1 text-xs">A further call update is queued. The record above describes the last saved response.</p> : null}
        {item.googleEventUrl ? <a className="mt-1 inline-flex min-h-11 items-center underline underline-offset-4" href={item.googleEventUrl} target="_blank" rel="noreferrer">Open Google Calendar ↗</a> : null}
      </li>)}</ul> : <p className="mt-4 text-sm">No calendar invitation records or registered calls in this period. Check the member’s Circle and call audience in Events.</p>}
      {report.invitations.length === 50 ? <p className="mt-3 text-xs text-[color:var(--operator-muted)]">Showing up to 50 calls. Open Events for the full schedule.</p> : null}
    </>}
  </details>;
}
