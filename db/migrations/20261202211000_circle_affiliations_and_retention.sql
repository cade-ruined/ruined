begin;
set local lock_timeout = '10s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

alter table public.circle_member_assignments add column assignment_kind text not null default 'primary'
  check (assignment_kind in ('primary','affiliation'));
drop index public.circle_member_assignments_one_active_idx;
create unique index circle_member_assignments_one_active_idx on public.circle_member_assignments(member_id)
  where ended_at is null and assignment_kind='primary';
create unique index circle_member_assignments_one_seat on public.circle_member_assignments(circle_id,member_id) where ended_at is null;
alter table public.circles drop constraint circles_status_check;
alter table public.circles add constraint circles_status_check check (status in ('forming','active','vacant','completed','archived'));

-- The original founding team is historical. An additional seat never confers that identity.
create function private.ruined_circle_affiliation_eligible(target uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  select exists(select 1 from public.platform_users u join public.ruined_members m on m.id=u.member_id
    join public.member_lifecycle l on l.member_id=m.id and l.account_state='active'
    join public.platform_role_grants member_grant on member_grant.auth_user_id=u.auth_user_id
      and member_grant.role_slug='member' and member_grant.revoked_at is null
    where m.id=target and m.deleted_at is null and u.status='active' and u.person_id=m.person_id
      and (exists(select 1 from public.platform_role_grants g where g.auth_user_id=u.auth_user_id
        and g.role_slug='ops_admin' and g.revoked_at is null)
        or exists(select 1 from public.circle_member_assignments h where h.member_id=m.id and h.assignment_kind='primary'
          and h.circle_id='e140cf3c-dd56-4164-b7e4-6c97fbd39d3e'::uuid)))
$$;
revoke all on function private.ruined_circle_affiliation_eligible(uuid) from public,anon,authenticated;

-- Reveal belongs to the specific seat. A grant tied to a former placement cannot reveal a new Circle.
create function private.ruined_circle_seat_is_revealed(target_member_id uuid,target_circle_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.circle_member_assignments a join public.circles c on c.id=a.circle_id
    join public.member_lifecycle l on l.member_id=a.member_id
    where a.circle_id=target_circle_id and a.member_id=target_member_id and a.ended_at is null
      and a.assigned_at<=statement_timestamp() and c.status in ('forming','active')
      and (c.status='forming' or c.activated_at<=statement_timestamp())
      and (c.ends_at is null or c.ends_at>=statement_timestamp())
      and ((a.assignment_kind='affiliation' and c.status='active' and private.ruined_circle_affiliation_eligible(a.member_id))
        or (a.assignment_kind='primary' and (l.foundations_state='completed' or exists(
          select 1 from public.member_circle_reveal_grants g where g.circle_member_assignment_id=a.id
          and g.member_id=a.member_id and g.circle_id=a.circle_id and g.revoked_at is null
          and g.granted_at<=statement_timestamp() and c.status='active')))))
$$;
revoke all on function private.ruined_circle_seat_is_revealed(uuid,uuid) from public, anon, authenticated;

create function private.ruined_guard_circle_assignment_kind() returns trigger
language plpgsql set search_path='' as $$
begin
  if tg_op='UPDATE' and new.assignment_kind<>old.assignment_kind then
    raise exception 'End the existing seat before changing its placement type.' using errcode='23514';
  end if;
  if tg_op='INSERT' and new.ended_at is null then
    if new.assignment_kind='affiliation' and not private.ruined_circle_affiliation_eligible(new.member_id) then
      raise exception 'Additional Circle seats require a founder or active member administrator.' using errcode='23514';
    end if;
    if new.assignment_kind='primary' and new.circle_id='e140cf3c-dd56-4164-b7e4-6c97fbd39d3e'::uuid then
      raise exception 'Use Add founder or admin for Founders Circle.' using errcode='23514';
    end if;
  end if;
  return new;
end $$;
revoke all on function private.ruined_guard_circle_assignment_kind() from public,anon,authenticated;
create trigger circle_assignment_kind_guard before insert or update of assignment_kind on public.circle_member_assignments
  for each row execute function private.ruined_guard_circle_assignment_kind();

-- A secondary staff seat is separate from a member's graduation or transfer.
drop trigger if exists circle_member_assignments_90_queue_work on public.circle_member_assignments;
create trigger circle_member_assignments_90_queue_work after insert on public.circle_member_assignments
  for each row when (new.assignment_kind='primary') execute function private.ruined_queue_circle_assignment_work();

-- A founder who becomes a primary member of the same Circle can continue leading it.
drop trigger circle_member_assignments_end_supporter on public.circle_member_assignments;
create trigger circle_member_assignments_end_supporter after update of ended_at on public.circle_member_assignments
  for each row when (old.ended_at is null and new.ended_at is not null
    and (new.end_reason is distinct from 'primary_placement' or old.assignment_kind <> 'affiliation'))
  execute function private.ruined_end_supporter_on_circle_departure();
create function private.ruined_check_affiliation_promotion() returns trigger language plpgsql set search_path='' as $$
begin
  if not exists (select 1 from public.circle_member_assignments a where a.member_id=new.member_id and a.circle_id=new.circle_id
    and a.assignment_kind='primary' and a.ended_at is null) then
    raise exception 'A continued Circle placement requires a primary seat in the same Circle.' using errcode='23514';
  end if;
  return null;
end $$;
revoke all on function private.ruined_check_affiliation_promotion() from public,anon,authenticated;
create constraint trigger circle_affiliation_promotion after update of ended_at on public.circle_member_assignments
  deferrable initially deferred for each row when (old.ended_at is null and new.ended_at is not null
    and old.assignment_kind='affiliation' and new.end_reason='primary_placement')
  execute function private.ruined_check_affiliation_promotion();

-- The committed naming position also survives archival and deletion of an unused draft.
create table private.circle_naming_sequence (
  singleton boolean primary key default true check(singleton), next_index integer not null check(next_index between 0 and 25)
);
insert into private.circle_naming_sequence(singleton,next_index)
  select true,coalesce((ascii(upper(left(name,1)))-64)%26,0)
  from (select (select c.name from public.circles c where c.id<>'e140cf3c-dd56-4164-b7e4-6c97fbd39d3e'::uuid
    and c.name ~ '^[A-Za-z]' order by c.created_at desc,c.id desc limit 1) as name) seed;
revoke all on private.circle_naming_sequence from public,anon,authenticated;

create or replace function private.ruined_assert_couple_circle(target_member_id uuid)
returns void language plpgsql security invoker set search_path = '' as $$
declare partner_id uuid;
begin
  partner_id := private.ruined_circle_couple_partner(target_member_id);
  if partner_id is not null and exists (
    select 1 from public.circle_member_assignments own
    join public.circle_member_assignments partner on partner.member_id = partner_id and partner.ended_at is null and partner.assignment_kind='primary'
    where own.member_id = target_member_id and own.ended_at is null and own.assignment_kind='primary' and own.circle_id <> partner.circle_id
  ) then
    raise exception using errcode = 'P4206', message = 'Couples membership partners must be placed in the same Circle.';
  end if;
end
$$;

create or replace function private.ruined_guard_circle_activation_audit()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  invalidates_completion_proof boolean;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'forming' then
      raise exception 'A Circle must be created as forming before activation.'
        using errcode = '23514';
    end if;

    if new.activated_by_auth_user_id is not null or new.activated_at is not null then
      raise exception 'A forming Circle cannot carry activation evidence.'
        using errcode = '23514';
    end if;

    return new;
  end if;

  -- A retirement is not a member removal. Circle-row serialization matches
  -- assignment capacity guards, so no current roster may be stranded.
  if new.status in ('vacant','archived') and old.status <> new.status and exists (
    select 1 from public.circle_member_assignments
    where circle_id = old.id and ended_at is null
  ) then
    raise exception 'Move all members before archiving a Circle.' using errcode = '23514';
  end if;

  if old.status = 'forming' then
    if new.status not in ('forming', 'active', 'archived') then
      raise exception 'A forming Circle may only remain forming, become active, or be archived.'
        using errcode = '23514';
    end if;

    if new.status = 'forming' then
      if new.activated_by_auth_user_id is not null or new.activated_at is not null then
        raise exception 'A forming Circle cannot carry activation evidence.'
          using errcode = '23514';
      end if;

      return new;
    end if;

    if new.status = 'archived' then
      -- ruined_circle_retirement_v1: never invent activation to retire a draft.
      if new.id is distinct from old.id
        or new.starts_at is distinct from old.starts_at
        or old.activated_at is not null
        or old.activated_by_auth_user_id is not null
        or new.activated_at is not null
        or new.activated_by_auth_user_id is not null
      then
        raise exception 'Archiving a forming Circle must preserve its identity and unactivated history.'
          using errcode = '23514';
      end if;
    else
      if new.starts_at is null
        or new.starts_at > statement_timestamp()
        or new.activated_by_auth_user_id is null
      then
        raise exception 'Circle activation requires a start time and activation actor.'
          using errcode = '23514';
      end if;

      new.activated_at := statement_timestamp();
    end if;
  else
    if not (
      (old.status = 'active' and new.status in ('active', 'completed', 'archived', 'vacant'))
      or (old.status = 'vacant' and new.status in ('vacant','active','archived'))
      or (old.status = 'archived' and old.id = 'e140cf3c-dd56-4164-b7e4-6c97fbd39d3e'::uuid and new.status = 'active'
          and old.activated_at is not null and exists(select 1 from public.circle_member_assignments a
            where a.circle_id = old.id and a.ended_at is null and a.assignment_kind = 'affiliation'))
      or (old.status = 'completed' and new.status in ('completed', 'archived'))
      or (old.status = 'archived' and new.status = 'archived')
    ) then
      raise exception 'That Circle status transition is not allowed.'
        using errcode = '23514';
    end if;

    if new.activated_by_auth_user_id is distinct from old.activated_by_auth_user_id then
      raise exception 'Circle activation attribution is immutable.'
        using errcode = '23514';
    end if;

    if new.activated_at is distinct from old.activated_at then
      raise exception 'Circle activation time is immutable.'
        using errcode = '23514';
    end if;

    if new.starts_at is distinct from old.starts_at then
      raise exception 'A Circle start time is immutable after activation.'
        using errcode = '23514';
    end if;

    if old.status in ('completed', 'archived')
      and new.status <> 'active' and new.ends_at is distinct from old.ends_at
    then
      raise exception 'A completed Circle end time is immutable.'
        using errcode = '23514';
    end if;
  end if;

  if new.status = 'active'
    and new.ends_at is not null
    and new.ends_at < statement_timestamp()
  then
    raise exception 'An active Circle cannot have an elapsed end time.'
      using errcode = '23514';
  end if;

  if new.status in ('completed', 'archived', 'vacant') and (
    new.ends_at is null
    or new.ends_at > statement_timestamp()
    or new.ends_at < new.activated_at
  ) then
    raise exception 'A completed Circle requires a trustworthy end time.'
      using errcode = '23514';
  end if;

  select exists (
    select 1
    from public.circle_member_assignments assignment
    join public.foundation_enrollments enrollment
      on enrollment.completion_circle_assignment_id = assignment.id
    where assignment.circle_id = old.id
      and enrollment.status = 'completed'
      and (
        new.id is distinct from old.id
        or new.starts_at is null
        or new.starts_at > enrollment.completed_at
        or new.activated_at is null
        or new.activated_at > enrollment.completed_at
        or not (
          (
            new.status = 'active'
            and (
              new.ends_at is null
              or new.ends_at >= enrollment.completed_at
            )
          )
          or (
            new.status in ('completed', 'archived','vacant')
            and new.ends_at is not null
            and new.ends_at >= enrollment.completed_at
          )
        )
      )
  ) into invalidates_completion_proof;

  if invalidates_completion_proof then
    raise exception 'A Circle cannot invalidate Foundation completion proof.'
      using
        errcode = '23514',
        constraint = 'foundation_enrollments_completion_proof_check';
  end if;

  return new;
end;
$$;



create or replace function private.ruined_member_circle_is_revealed(requested_member_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (select 1 from public.member_lifecycle l where l.member_id=requested_member_id and l.foundations_state='completed')
    or exists (select 1 from public.circle_member_assignments a where a.member_id=requested_member_id
      and a.ended_at is null and private.ruined_circle_seat_is_revealed(requested_member_id,a.circle_id))
$$;
create function private.ruined_current_circle_seat_is_revealed(requested_circle_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select private.ruined_circle_seat_is_revealed(private.ruined_current_active_access_member_id(),requested_circle_id)
$$;
revoke all on function private.ruined_current_circle_seat_is_revealed(uuid) from public,anon,authenticated;
grant execute on function private.ruined_current_circle_seat_is_revealed(uuid) to authenticated;
drop policy circle_member_assignments_select_self on public.circle_member_assignments;
create policy circle_member_assignments_select_self on public.circle_member_assignments for select to authenticated using (
  member_id=private.ruined_current_active_access_member_id() and private.ruined_current_circle_seat_is_revealed(circle_id)
);

create or replace function private.ruined_notification_circle_is_visible(requested_type text, requested_announcement_id uuid, requested_dispatch_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select (requested_type<>'circle' or private.ruined_current_circle_is_revealed())
    and (requested_announcement_id is null or private.ruined_can_read_announcement(requested_announcement_id))
    and not exists (
      select 1 from public.operator_notification_dispatches d where d.id=requested_dispatch_id and (
        (d.target_type='circle' and not private.ruined_current_circle_seat_is_revealed(d.target_id))
        or (d.target_type='block' and not exists (select 1 from public.block_circle_assignments b
          where b.block_id=d.target_id and b.ended_at is null and b.assigned_at<=statement_timestamp()
            and private.ruined_current_circle_seat_is_revealed(b.circle_id)))
      )
    )
$$;

create or replace function private.ruined_current_active_access_block_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select block_assignment.block_id
  from public.circle_member_assignments member_assignment
  join public.block_circle_assignments block_assignment
    on block_assignment.circle_id = member_assignment.circle_id
    and block_assignment.ended_at is null
  where private.ruined_circle_seat_is_revealed(member_assignment.member_id, member_assignment.circle_id)
    and member_assignment.member_id = private.ruined_current_active_access_member_id()
    and member_assignment.ended_at is null
  order by (member_assignment.assignment_kind='primary') desc, block_assignment.assigned_at desc
  limit 1
$$;

create or replace function private.ruined_can_access_learning_resource(
  requested_learning_resource_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.learning_resources resource
    where resource.id = requested_learning_resource_id
      and resource.status = 'published'
      and (
        exists (
          select 1
          from public.learning_resource_targets target
          where target.learning_resource_id = resource.id
            and (
              (target.audience_type = 'all_members'
                and private.ruined_current_active_access_member_id() is not null)
              or (target.audience_type = 'circle' and exists (
                select 1 from public.circle_member_assignments assignment
                where private.ruined_circle_seat_is_revealed(assignment.member_id, assignment.circle_id) and assignment.circle_id = target.circle_id
                  and assignment.member_id = private.ruined_current_active_access_member_id()
                  and assignment.ended_at is null
              ))
              or (target.audience_type = 'block' and exists (
                select 1 from public.circle_member_assignments circle_assignment
                join public.block_circle_assignments block_assignment
                  on block_assignment.circle_id = circle_assignment.circle_id
                  and block_assignment.ended_at is null
                where private.ruined_circle_seat_is_revealed(circle_assignment.member_id, circle_assignment.circle_id) and block_assignment.block_id = target.block_id
                  and circle_assignment.member_id = private.ruined_current_active_access_member_id()
                  and circle_assignment.ended_at is null
              ))
              or (target.audience_type = 'progression' and exists (
                select 1 from public.member_lifecycle lifecycle
                where lifecycle.member_id = private.ruined_current_active_access_member_id()
                  and lifecycle.current_progression_level_slug = target.progression_level_slug
              ))
            )
        )
        or exists (
          select 1
          from public.circle_resources circle_resource
          join public.circle_member_assignments assignment
            on assignment.circle_id = circle_resource.circle_id
            and assignment.ended_at is null
          where private.ruined_circle_seat_is_revealed(assignment.member_id, assignment.circle_id)
            and circle_resource.learning_resource_id = resource.id
            and circle_resource.ended_at is null
            and assignment.member_id = private.ruined_current_active_access_member_id()
        )
      )
  )
$$;

create or replace function private.ruined_can_read_announcement(
  requested_announcement_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with current_access as (
    select private.ruined_current_updates_member_id() as member_id
  )
  select exists (
    select 1
    from current_access access
    join public.member_announcements announcement
      on announcement.id = requested_announcement_id
    join public.member_announcement_targets target
      on target.announcement_id = announcement.id
    where access.member_id is not null
      and announcement.status = 'published'
      and announcement.published_at <= statement_timestamp()
      and (
        target.target_type = 'all_active_members'
        or (target.target_type = 'member'
          and target.member_id = access.member_id)
        or (target.target_type = 'circle' and exists (
          select 1
          from public.circle_member_assignments assignment
          where private.ruined_circle_seat_is_revealed(assignment.member_id, assignment.circle_id) and assignment.circle_id = target.circle_id
            and assignment.member_id = access.member_id
            and assignment.ended_at is null
        ))
        or (target.target_type = 'block' and exists (
          select 1
          from public.circle_member_assignments circle_assignment
          join public.block_circle_assignments block_assignment
            on block_assignment.circle_id = circle_assignment.circle_id
            and block_assignment.ended_at is null
          where private.ruined_circle_seat_is_revealed(circle_assignment.member_id, circle_assignment.circle_id) and block_assignment.block_id = target.block_id
            and circle_assignment.member_id = access.member_id
            and circle_assignment.ended_at is null
        ))
        or (target.target_type = 'progression' and exists (
          select 1
          from public.member_lifecycle lifecycle
          where lifecycle.member_id = access.member_id
            and lifecycle.current_progression_level_slug = target.progression_level_slug
        ))
      )
  )
$$;

-- Graduation proof belongs to the primary placement.
create or replace function private.ruined_require_foundation_completion_circle()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  active_assignment_id bigint;
  completed_prior_count integer;
  completion_time timestamptz := statement_timestamp();
  expected_prior_count integer;
  final_position integer;
  final_unit_complete boolean;
  final_unit_slug text;
  locked_member_id uuid;
  required_after_final_count integer;
  required_prior_count integer;
begin
  if tg_op = 'DELETE' then
    if old.status <> 'completed' then
      return old;
    end if;

    update public.ruined_members
    set updated_at = updated_at
    where id = old.member_id
    returning id into locked_member_id;

    if locked_member_id is null then
      raise exception 'Foundation enrollment references an unknown member.'
        using errcode = '23503';
    end if;

    raise exception 'A completed Foundation enrollment and its Circle proof cannot be deleted.'
      using
        errcode = '23514',
        constraint = 'foundation_enrollments_completion_proof_check';
  end if;

  if tg_op = 'UPDATE' and old.status = 'completed' then
    if new.status is distinct from old.status
      or new.member_id is distinct from old.member_id
      or new.foundation_version_id is distinct from old.foundation_version_id
      or new.completed_at is distinct from old.completed_at
      or new.completion_circle_assignment_id is distinct from old.completion_circle_assignment_id
    then
      raise exception 'Foundation completion identity and proof are immutable.'
        using
          errcode = '23514',
          constraint = 'foundation_enrollments_completion_proof_check';
    end if;

    return new;
  end if;

  if new.status <> 'completed' then
    return new;
  end if;

  -- A real row update serializes against Stripe and Circle mutations at Read
  -- Committed and produces a retryable serialization failure at stricter levels.
  update public.ruined_members
  set updated_at = updated_at
  where id = new.member_id
  returning id into locked_member_id;

  if locked_member_id is null then
    raise exception 'Foundation enrollment references an unknown member.'
      using errcode = '23503';
  end if;

  select
    version_record.configuration ->> 'final_unit_slug',
    (version_record.configuration ->> 'required_prior_unit_count')::integer
  into final_unit_slug, expected_prior_count
  from public.foundation_versions version_record
  where version_record.id = new.foundation_version_id;

  if nullif(btrim(final_unit_slug), '') is null
    or expected_prior_count is null
    or expected_prior_count < 0
  then
    raise exception 'Foundation version is missing a valid completion contract.'
      using
        errcode = '23514',
        constraint = 'foundation_enrollments_completion_requirements';
  end if;

  select unit_record.position
  into final_position
  from public.foundation_units unit_record
  where unit_record.foundation_version_id = new.foundation_version_id
    and unit_record.unit_slug = final_unit_slug
    and unit_record.is_required = true;

  if final_position is null then
    raise exception 'Foundation version is missing its required final unit.'
      using
        errcode = '23514',
        constraint = 'foundation_enrollments_completion_requirements';
  end if;

  select
    count(*) filter (
      where unit_record.is_required = true
        and unit_record.position < final_position
    ),
    count(*) filter (
      where unit_record.is_required = true
        and unit_record.position < final_position
        and progress.status = 'completed'
    ),
    count(*) filter (
      where unit_record.is_required = true
        and unit_record.position > final_position
    ),
    coalesce(
      bool_or(
        unit_record.is_required = true
        and unit_record.position = final_position
        and progress.status = 'completed'
      ),
      false
    )
  into
    required_prior_count,
    completed_prior_count,
    required_after_final_count,
    final_unit_complete
  from public.foundation_units unit_record
  left join public.foundation_unit_progress progress
    on progress.enrollment_id = new.id
    and progress.unit_id = unit_record.id
    and progress.foundation_version_id = new.foundation_version_id
  where unit_record.foundation_version_id = new.foundation_version_id;

  if required_prior_count <> expected_prior_count
    or completed_prior_count <> expected_prior_count
    or required_after_final_count <> 0
    or final_unit_complete is distinct from true
  then
    raise exception
      'Foundation completion requires % prior required units and the final unit.',
      expected_prior_count
      using
        errcode = '23514',
        constraint = 'foundation_enrollments_completion_requirements';
  end if;

  -- The member-row lock serializes assignment changes. A no-key-update lock on
  -- the Circle row also serializes its status with the active-status check.
  select assignment.id
  into active_assignment_id
  from public.circle_member_assignments assignment
  join public.circles circle_record on circle_record.id = assignment.circle_id
  where assignment.member_id = new.member_id
    and assignment.assignment_kind = 'primary'
    and assignment.ended_at is null
    and assignment.assigned_at <= completion_time
    and circle_record.status = 'active'
    and circle_record.starts_at is not null
    and circle_record.starts_at <= completion_time
    and circle_record.activated_at is not null
    and circle_record.activated_at <= completion_time
    and (
      circle_record.ends_at is null
      or circle_record.ends_at >= completion_time
    )
  order by assignment.assigned_at desc, assignment.id desc
  limit 1
  for no key update of circle_record;

  -- Graduation now precedes Circle placement. Retain a current primary seat as
  -- optional historical proof without restoring the former completion gate.
  new.progress_percent := 100;
  new.completed_at := completion_time;
  new.completion_circle_assignment_id := active_assignment_id;
  return new;
end;
$$;

-- Check the final state after a multi-member transfer or a founder replacement.
create function private.ruined_check_active_circle_roster() returns trigger language plpgsql set search_path='' as $$
declare target uuid;
begin
  if tg_table_name='circles' then target := new.id; else target := old.circle_id; end if;
  if exists(select 1 from public.circles c where c.id=target and c.status='active')
     and not exists(select 1 from public.circle_member_assignments a where a.circle_id=target and a.ended_at is null) then
    raise exception 'Decide how to keep or close the last member’s Circle.' using errcode='23514';
  end if;
  return null;
end $$;
revoke all on function private.ruined_check_active_circle_roster() from public,anon,authenticated;
create constraint trigger circle_preserve_roster after update of status on public.circles
  deferrable initially deferred for each row execute function private.ruined_check_active_circle_roster();
create constraint trigger circle_preserve_departure after update of ended_at,circle_id or delete on public.circle_member_assignments
  deferrable initially deferred for each row execute function private.ruined_check_active_circle_roster();
commit;
