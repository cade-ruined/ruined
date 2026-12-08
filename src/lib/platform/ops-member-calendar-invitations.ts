import "server-only";

import { getApplicationDatabase } from "@/lib/database/server";
import { OpsRepositoryError, requireOpsAdmin } from "@/lib/platform/ops-repository";

export type OpsMemberCalendarInvitations = {
  checkedAt: string;
  invitations: Array<{
    experienceId: string; title: string; startsAt: string; timeZone: string;
    recipientEmail: string | null; recordedAt: string | null;
    action: "add" | "update" | "remove" | "observe" | null;
    outcome: "requested" | "applied" | "failed" | "skipped" | null;
    responseStatus: string | null; calendarStatus: string | null;
    googleEventUrl: string | null; invitationOpensAt: string;
  }>;
};

function googleCalendarUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      && ["calendar.google.com", "www.google.com"].includes(url.hostname)
      && url.pathname.startsWith("/calendar") ? url.href : null;
  } catch { return null; }
}

/** Read-only provider acknowledgements. An applied record is not an inbox receipt or a live RSVP lookup. */
export async function getOpsMemberCalendarInvitations(actorAuthUserId: string, memberId: string): Promise<OpsMemberCalendarInvitations> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(memberId)) {
    throw new OpsRepositoryError("invalid_request", "Choose a valid member.");
  }
  return getApplicationDatabase().begin(async tx => {
    await requireOpsAdmin(tx, actorAuthUserId);
    const [member] = await tx<Array<{ id: string }>>`select id from ruined_members where id=${memberId}::uuid and deleted_at is null`;
    if (!member) throw new OpsRepositoryError("not_found", "Member not found.");
    const rows = await tx<Array<{
      experienceId: string; title: string; startsAt: Date | string; timeZone: string;
      recipientEmail: string | null; recordedAt: Date | string | null;
      action: OpsMemberCalendarInvitations["invitations"][number]["action"];
      outcome: OpsMemberCalendarInvitations["invitations"][number]["outcome"];
      responseStatus: string | null; calendarStatus: string | null; googleEventUrl: string | null;
    }>>`
      select event.id as "experienceId",event.title,event.starts_at as "startsAt",event.timezone as "timeZone",
        latest.attendee_email as "recipientEmail",latest.occurred_at as "recordedAt",
        latest.action,latest.outcome,latest.provider_response_status as "responseStatus",
        link.status as "calendarStatus",link.provider_html_url as "googleEventUrl"
      from experiences event
      left join experience_calendar_links link on link.experience_id=event.id and link.provider='google'
      left join lateral (
        select attendee_email,occurred_at,action,outcome,provider_response_status
        from experience_calendar_attendee_events
        where experience_id=event.id and member_id=${memberId}::uuid
        order by occurred_at desc,id desc limit 1
      ) latest on true
      where event.starts_at between statement_timestamp()-interval '90 days' and statement_timestamp()+interval '90 days'
        and (latest.occurred_at is not null or exists(select 1 from experience_registrations registration
          where registration.experience_id=event.id and registration.member_id=${memberId}::uuid and registration.status='registered'))
      order by (event.starts_at>=statement_timestamp()) desc,
        case when event.starts_at>=statement_timestamp() then event.starts_at end asc,
        event.starts_at desc,event.id limit 50
    `;
    return {
      checkedAt: new Date().toISOString(),
      invitations: rows.map(row => ({ ...row,
        startsAt: new Date(row.startsAt).toISOString(),
        recordedAt: row.recordedAt ? new Date(row.recordedAt).toISOString() : null,
        googleEventUrl: googleCalendarUrl(row.googleEventUrl),
        invitationOpensAt: new Date(new Date(row.startsAt).getTime() - 7 * 86_400_000).toISOString(),
      })),
    };
  });
}
