begin;
set local lock_timeout = '10s';
set local statement_timeout = '60s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

alter table public.experience_calendar_links
  add column if not exists next_invitation_at timestamptz;

create index if not exists experience_calendar_links_invitation_due_idx
  on public.experience_calendar_links(livemode, next_invitation_at)
  where status = 'active' and next_invitation_at is not null;

-- Existing organizer events keep their guest lists. Review each future event
-- when its own invitation window opens, including calls already in-window.
-- Subtract local calendar days so a DST transition preserves the local hour.
update public.experience_calendar_links link
set next_invitation_at = ((experience.starts_at at time zone 'America/Denver') - interval '7 days')
      at time zone 'America/Denver',
    version = link.version + 1,
    updated_at = statement_timestamp()
from public.experiences experience
where experience.id = link.experience_id and experience.status = 'published'
  and experience.starts_at > statement_timestamp()
  and link.status = 'active' and link.livemode is not null
  and link.provider = 'google' and link.next_invitation_at is null;

comment on column public.experience_calendar_links.next_invitation_at is
  'Earliest time to re-evaluate deferred guests on an otherwise synced event. NULL when no invitation is outstanding.';
commit;
