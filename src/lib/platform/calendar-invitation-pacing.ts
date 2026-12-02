import "server-only";

import type postgres from "postgres";

const HOUR = 60 * 60_000;
const FINAL_NOTICE = 15 * 60_000;
const PRIORITY_RECHECK = 5 * 60_000;

type PacingInput = {
  experienceId: string;
  startsAt: Date | string;
  candidates: ReadonlyArray<{ personId: string }>;
  livemode: boolean;
  eligiblePersonIdsForEvent: (experienceId: string) => Promise<ReadonlySet<string>>;
};

type PacingResult = { readyPersonIds: Set<string>; nextCheckAt: Date | null };

// The reservation transaction holds the locks through the immutable request insert.
// A competing request then sees either its in-flight snapshot or its applied add.
export async function paceCalendarInvitationAdditions(
  tx: postgres.TransactionSql,
  input: PacingInput,
): Promise<PacingResult> {
  const personIds = [...new Set(input.candidates.map(candidate => candidate.personId))];
  if (!personIds.length) return { readyPersonIds: new Set(), nextCheckAt: null };

  await tx`
    select pg_advisory_xact_lock(29049, recipient_key)
    from (
      select distinct hashtext(value) as recipient_key
      from jsonb_array_elements_text(${tx.json(personIds)}::jsonb)
      order by recipient_key
    ) recipients
  `;
  const [{ now }] = await tx<Array<{ now: Date | string }>>`select statement_timestamp() as now`;
  const nowMs = new Date(now).getTime();
  const startMs = new Date(input.startsAt).getTime();
  if (nowMs >= startMs) return { readyPersonIds: new Set(), nextCheckAt: null };
  const deadline = startMs - FINAL_NOTICE;
  if (nowMs >= deadline) return { readyPersonIds: new Set(personIds), nextCheckAt: null };

  const recent = await tx<Array<{ person_id: string; invited_at: Date | string }>>`
    with recipients as (
      select value::uuid as id from jsonb_array_elements_text(${tx.json(personIds)}::jsonb)
    ), invitations as (
      select history.person_id, history.occurred_at as invited_at
      from experience_calendar_attendee_events history
      join recipients on recipients.id = history.person_id
      join experience_calendar_links link on link.id = history.calendar_link_id
      where link.livemode = ${input.livemode} and history.experience_id <> ${input.experienceId}::uuid
        and history.action = 'add' and history.outcome = 'applied'
        and history.occurred_at > ${new Date(nowMs - HOUR)}::timestamptz
      union all
      select recipients.id, coalesce(request.last_attempt_at, request.created_at) as invited_at
      from experience_calendar_sync_requests request
      join experience_calendar_links link on link.current_sync_request_id = request.id
      cross join lateral jsonb_array_elements(request.event_snapshot->'attendees') guest
      join recipients on recipients.id::text = guest->>'personId'
      left join lateral (
        select prior.event_snapshot->'attendees' as attendees
        from experience_calendar_sync_requests prior
        where prior.calendar_link_id = link.id and prior.status = 'succeeded'
          and prior.action in ('create','update','reconcile')
        order by prior.completed_at desc, prior.created_at desc
        limit 1
      ) previous on true
      where link.livemode = ${input.livemode} and request.experience_id <> ${input.experienceId}::uuid
        and request.action in ('create','update','reconcile') and request.status in ('queued','processing')
        and coalesce(request.last_attempt_at, request.created_at) > ${new Date(nowMs - HOUR)}::timestamptz
        and not exists (
          select 1 from jsonb_array_elements(previous.attendees) prior_guest
          where prior_guest->>'email' = guest->>'email'
        )
    )
    select person_id, max(invited_at) as invited_at from invitations group by person_id
  `;
  const due = new Map(personIds.map(id => [id, nowMs]));
  for (const row of recent) {
    due.set(row.person_id, Math.min(deadline, new Date(row.invited_at).getTime() + HOUR));
  }

  // Direct operator and member syncs may target a later call before the cron
  // reaches the earlier one. Give the earlier ready event the first slot, but
  // only for people still eligible who have not already been invited to it.
  if ([...due.values()].some(time => time <= nowMs)) {
    const earlier = await tx<Array<{ id: string; already_invited: string[] }>>`
      select experience.id, array(
        select attendee->>'personId' from jsonb_array_elements(previous.attendees) attendee
      ) as already_invited
      from experiences experience
      join experience_calendar_links link on link.experience_id = experience.id
      left join lateral (
        select request.event_snapshot->'attendees' as attendees from experience_calendar_sync_requests request
        where request.calendar_link_id = link.id and request.status = 'succeeded'
          and request.action in ('create','update','reconcile')
        order by request.completed_at desc, request.created_at desc limit 1
      ) previous on true
      where link.livemode = ${input.livemode}
        and experience.status = 'published' and experience.starts_at > ${now}::timestamptz
        and (experience.starts_at, experience.id) < (${input.startsAt}::timestamptz, ${input.experienceId}::uuid)
        and experience.id <> ${input.experienceId}::uuid
        and link.meet_url is not null
        and ((link.status = 'active' and link.next_invitation_at <= ${now}::timestamptz)
          or (link.status = 'pending_update' and link.next_reconcile_at <= ${now}::timestamptz))
      order by experience.starts_at, experience.id
    `;
    for (const event of earlier) {
      const alreadyInvited = new Set(event.already_invited);
      const competing = personIds.filter(id => due.get(id)! <= nowMs && !alreadyInvited.has(id));
      if (!competing.length) continue;
      const eligible = await input.eligiblePersonIdsForEvent(event.id);
      for (const id of competing) {
        if (eligible.has(id)) due.set(id, Math.min(deadline, nowMs + PRIORITY_RECHECK));
      }
    }
  }
  const readyPersonIds = new Set<string>();
  let next = Infinity;
  for (const [personId, time] of due) {
    if (time <= nowMs) readyPersonIds.add(personId);
    else next = Math.min(next, time);
  }
  return { readyPersonIds, nextCheckAt: Number.isFinite(next) ? new Date(next) : null };
}
