begin;

set local lock_timeout = '10s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

-- F2/F3 are explicit operator awards. They never stand in for saved work,
-- attendance, or completion of the Foundations program.
create table private.member_foundations_badge_grants (
  member_id uuid not null references public.ruined_members(id) on delete cascade,
  badge_key text not null check (badge_key in ('foundations-2','foundations-3')),
  awarded_by_auth_user_id uuid not null references public.platform_users(auth_user_id),
  awarded_at timestamptz not null default statement_timestamp() check (isfinite(awarded_at)),
  reason text not null check (length(btrim(reason)) between 1 and 2000),
  primary key (member_id,badge_key)
);
alter table private.member_foundations_badge_grants enable row level security;
revoke all on private.member_foundations_badge_grants from public,anon,authenticated;
grant select,insert on private.member_foundations_badge_grants to service_role;
comment on table private.member_foundations_badge_grants is
  'Explicit F2/F3 operator award evidence; does not record or imply work, attendance, or Foundations completion.';

create function private.ruined_guard_foundations_badge_grant() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then raise exception 'Foundations badge grant evidence is immutable.'; end if;
  if new.awarded_at > statement_timestamp() then raise exception 'A badge cannot be awarded in the future.'; end if;
  perform actor.auth_user_id from public.platform_users actor
    join public.platform_role_grants role on role.auth_user_id=actor.auth_user_id
    where actor.auth_user_id=new.awarded_by_auth_user_id and actor.status='active'
      and role.role_slug='ops_admin' and role.revoked_at is null
    for share of actor,role;
  if not found then
    raise exception 'A current administrator must authorize a Foundations badge grant.';
  end if;
  perform member.id from public.ruined_members member
    join public.people person on person.id=member.person_id and person.status='active'
    join public.member_lifecycle lifecycle on lifecycle.member_id=member.id and lifecycle.account_state not in ('suspended','closed')
    where member.id=new.member_id and member.deleted_at is null and private.ruined_member_profile_released(member.id)
    for share of member,person,lifecycle;
  if not found then
    raise exception 'Foundations badge grants require an active released member profile.';
  end if;
  return new;
end $$;
create trigger member_foundations_badge_grant_guard before insert or update on private.member_foundations_badge_grants
  for each row execute function private.ruined_guard_foundations_badge_grant();

create function private.ruined_erase_foundations_badge_grants() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from private.member_foundations_badge_grants where member_id=new.id;
  return new;
end $$;
create trigger member_foundations_badge_grants_erasure after update of deleted_at on public.ruined_members
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function private.ruined_erase_foundations_badge_grants();

-- Existing rules remain authoritative for F1/F4 and every other badge. A new
-- catalog item starts unearned; only an explicit grant supplies its evidence.
alter function private.ruined_member_badge_progress(uuid) rename to ruined_member_badge_progress_before_manual_foundations;
create function private.ruined_member_badge_progress(target_member_id uuid)
returns table(badge_key text,progress integer,target integer,earned_at timestamptz,source_event_id text)
language sql stable security invoker set search_path = '' as $$
  select * from private.ruined_member_badge_progress_before_manual_foundations(target_member_id)
  union all
  select badge.key,case when evidence.member_id is null then 0 else 1 end,1,evidence.awarded_at,
    case when evidence.member_id is not null then 'manual-foundations:' || evidence.member_id::text || ':' || badge.key end
  from (values ('foundations-2'::text),('foundations-3'::text)) badge(key)
  join public.ruined_members member on member.id=target_member_id and member.deleted_at is null
  join public.people person on person.id=member.person_id and person.status='active'
  left join private.member_foundations_badge_grants evidence on evidence.member_id=member.id and evidence.badge_key=badge.key
$$;

revoke all on function private.ruined_guard_foundations_badge_grant(),private.ruined_erase_foundations_badge_grants(),
  private.ruined_member_badge_progress_before_manual_foundations(uuid),private.ruined_member_badge_progress(uuid)
  from public,anon,authenticated;
grant execute on function private.ruined_guard_foundations_badge_grant(),
  private.ruined_member_badge_progress_before_manual_foundations(uuid),private.ruined_member_badge_progress(uuid) to service_role;

commit;
