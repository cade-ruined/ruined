begin;
set local lock_timeout = '10s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

-- Historical live cohorts did not always use the digital enrollment/workflow.
-- Record exactly what an administrator confirmed and which scheduled call the
-- member was registered for. This record is separate from attendance or work.
create table private.foundations_graduation_attestations (
  member_id uuid primary key references public.ruined_members(id) on delete restrict,
  experience_id uuid not null references public.experiences(id) on delete restrict,
  registration_id uuid not null unique references public.experience_registrations(id) on delete restrict,
  cohort_month text not null check (cohort_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  call_ended_at timestamptz not null,
  confirmed_by uuid not null references public.platform_users(auth_user_id) on delete restrict,
  confirmed_at timestamptz not null default statement_timestamp(),
  reason text not null check (length(btrim(reason)) between 1 and 2000),
  check (call_ended_at <= confirmed_at)
);
alter table private.foundations_graduation_attestations enable row level security;
revoke all on private.foundations_graduation_attestations from public, anon, authenticated, service_role;
create trigger foundations_graduation_attestations_immutable
  before update or delete on private.foundations_graduation_attestations
  for each row execute function public.ruined_reject_append_only_mutation();

-- Retain the original locking, enrollment proof, deletion and regression
-- checks. A recorded live-cohort attestation is the sole alternative evidence.
do $migration$
declare
  guard_definition text := pg_get_functiondef('private.ruined_require_completed_foundation_enrollment()'::regprocedure);
  original text := 'if not has_completed_enrollment then';
begin
  if position(original in guard_definition) = 0 then
    raise exception 'Unexpected Foundations lifecycle completion guard definition.';
  end if;
  execute replace(guard_definition, original,
    'if not has_completed_enrollment then
       if exists (select 1 from private.foundations_graduation_attestations where member_id = new.member_id) then
         return new;
       end if;');
end $migration$;

create function private.ruined_attest_foundations_graduation(
  target_member_id uuid, target_experience_id uuid, actor_id uuid, confirmation_reason text
) returns boolean language plpgsql security definer set search_path = '' as $function$
declare
  previous public.member_lifecycle%rowtype;
  existing_event_id uuid;
  registration_id uuid;
  cohort_month text;
  ended_at timestamptz;
  complimentary boolean;
  audit_key text := 'foundations-graduation-attestation:' || target_member_id::text;
  evidence jsonb;
begin
  perform account.auth_user_id from public.platform_users account
  join public.people person on person.id = account.person_id and person.status = 'active'
  join public.platform_role_grants role_grant on role_grant.auth_user_id = account.auth_user_id
    and role_grant.role_slug = 'ops_admin' and role_grant.revoked_at is null
  where account.auth_user_id = actor_id and account.status = 'active'
  for share of account, person, role_grant;
  if not found then
    raise exception 'An active Administrator must confirm graduation.' using errcode = '42501';
  end if;
  if confirmation_reason is null or length(btrim(confirmation_reason)) not between 1 and 2000 then
    raise exception 'A graduation confirmation reason is required.' using errcode = '22023';
  end if;

  perform member.id from public.ruined_members member
  join public.people person on person.id = member.person_id and person.status = 'active'
  join public.platform_users account on account.member_id = member.id and account.person_id = person.id and account.status = 'active'
  join public.platform_role_grants member_grant on member_grant.auth_user_id = account.auth_user_id
    and member_grant.role_slug = 'member' and member_grant.revoked_at is null
  where member.id = target_member_id and member.deleted_at is null
  for update of member for share of person, account, member_grant;
  if not found then raise exception 'An active member account is required.' using errcode = '23514'; end if;
  select attestation.experience_id into existing_event_id
  from private.foundations_graduation_attestations attestation where attestation.member_id = target_member_id;
  if found then
    if existing_event_id = target_experience_id then return false; end if;
    raise exception 'Graduation was already confirmed for a different call.' using errcode = '23514';
  end if;

  select * into strict previous from public.member_lifecycle where member_id = target_member_id for update;
  complimentary := private.ruined_lock_member_complimentary_funding(target_member_id);
  if previous.account_state <> 'active' or previous.standing_state <> 'active'
    or previous.administrative_onboarding_state <> 'completed' or previous.program_state not in ('onboarding', 'active')
    or previous.foundations_state = 'completed' or (previous.billing_state <> 'active' and not complimentary)
    or not private.ruined_member_profile_released(target_member_id) then
    raise exception 'Graduation requires an active, funded, onboarded member with a released profile.' using errcode = '23514';
  end if;
  if exists(select 1 from public.foundation_enrollments where member_id = target_member_id) then
    raise exception 'Use the existing Foundations enrollment to complete this member.' using errcode = '23514';
  end if;
  select registration.id, binding.cohort_month, experience.ends_at into registration_id, cohort_month, ended_at
  from public.experiences experience
  join private.member_email_cadence_event_bindings binding on binding.experience_id = experience.id
    and binding.kind = 'foundations_04' and binding.track = 'members' and binding.cohort_month is not null
  join public.experience_registrations registration on registration.experience_id = experience.id
    and registration.member_id = target_member_id and registration.status = 'registered'
  where experience.id = target_experience_id and experience.status in ('published', 'completed')
    and experience.cancelled_at is null and experience.ends_at <= statement_timestamp()
  for share of experience, binding, registration;
  if not found then
    raise exception 'The member must be registered for the specified, ended Foundations 04 cohort call.' using errcode = '23514';
  end if;

  insert into private.foundations_graduation_attestations
    (member_id, experience_id, registration_id, cohort_month, call_ended_at, confirmed_by, reason)
  values (target_member_id, target_experience_id, registration_id, cohort_month, ended_at, actor_id, btrim(confirmation_reason));
  update public.member_lifecycle set foundations_state = 'completed', program_state = 'active',
    version = version + 1, updated_at = statement_timestamp() where member_id = target_member_id;
  evidence := jsonb_build_object('experience_id',target_experience_id,'registration_id',registration_id,'cohort_month',cohort_month);
  insert into public.member_state_history
    (member_id,dimension,previous_state,next_state,reason_code,source,actor_auth_user_id,dedupe_key,metadata)
  values (target_member_id,'foundations',previous.foundations_state,'completed','live_cohort_graduation_attested',
    'ops',actor_id,audit_key || ':foundations',evidence);
  if previous.program_state <> 'active' then
    insert into public.member_state_history
      (member_id,dimension,previous_state,next_state,reason_code,source,actor_auth_user_id,dedupe_key,metadata)
    values (target_member_id,'program',previous.program_state,'active','live_cohort_graduation_attested',
      'ops',actor_id,audit_key || ':program',evidence);
  end if;
  insert into public.operator_audit_events
    (actor_auth_user_id,action,subject_type,subject_id,member_id,reason,before_snapshot,after_snapshot,metadata,dedupe_key)
  values (actor_id,'foundations.graduation_attested','member',target_member_id::text,target_member_id,btrim(confirmation_reason),
    jsonb_build_object('foundations',previous.foundations_state,'program',previous.program_state),
    jsonb_build_object('foundations','completed','program','active'),evidence,audit_key);
  return true;
end $function$;
revoke all on function private.ruined_attest_foundations_graduation(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function private.ruined_attest_foundations_graduation(uuid,uuid,uuid,text) to service_role;
commit;
