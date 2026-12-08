begin;
set local lock_timeout='10s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

create table private.graduation_workflow_start (
  singleton boolean primary key default true check(singleton), started_at timestamptz not null default statement_timestamp()
);
insert into private.graduation_workflow_start default values;
create table private.foundations_graduations (
  member_id uuid primary key references public.ruined_members(id),
  experience_id uuid not null references public.experiences(id),
  registration_id uuid not null references public.experience_registrations(id),
  basis text not null check(basis in ('operator_confirmation','course_completion','live_practice')),
  graduated_at timestamptz not null default statement_timestamp()
);
create table private.graduation_checks (
  registration_id uuid primary key references public.experience_registrations(id),
  checked_at timestamptz not null
);
alter table private.graduation_checks enable row level security;
revoke all on private.graduation_checks from public,anon,authenticated,service_role;
create table private.graduation_messages (
  id uuid primary key default gen_random_uuid(),
  member_id uuid not null references public.ruined_members(id),
  kind text not null check(kind in ('graduation','placement','transfer')),
  assignment_id bigint references public.circle_member_assignments(id),
  due_at timestamptz not null,
  available_at timestamptz not null default statement_timestamp(),
  status text not null default 'pending' check(status in ('pending','sent','cancelled','manual_review')),
  attempts integer not null default 0,
  first_attempt_at timestamptz,
  delivery_payload jsonb, provider_id text, sent_at timestamptz, last_error text,
  check((kind='graduation')=(assignment_id is null)),
  check((status='sent')=(sent_at is not null and provider_id is not null))
);
create unique index graduation_completion_mail_once on private.graduation_messages(member_id) where kind='graduation';
create unique index graduation_assignment_mail_once on private.graduation_messages(assignment_id) where assignment_id is not null;
create index graduation_messages_due on private.graduation_messages(available_at,due_at) where status='pending';
alter table private.graduation_workflow_start enable row level security;
alter table private.foundations_graduations enable row level security;
alter table private.graduation_messages enable row level security;
revoke all on private.graduation_workflow_start,private.foundations_graduations,private.graduation_messages from public,anon,authenticated,service_role;
create trigger foundations_graduations_immutable before update or delete on private.foundations_graduations
for each row execute function public.ruined_reject_append_only_mutation();

-- Preserve the original version/unit/member-requirement checks and immutable historical Circle proofs.
-- New graduates may finish before staff have selected their Circle.
alter table public.foundation_enrollments drop constraint foundation_enrollments_completion_proof_check;
alter table public.foundation_enrollments add constraint foundation_enrollments_completion_proof_check check(
  (status='completed' and completed_at is not null) or (status<>'completed' and completed_at is null and completion_circle_assignment_id is null)
);
do $migration$
declare def text; start_pos integer; end_pos integer;
begin
  def:=pg_get_functiondef('private.ruined_require_foundation_completion_circle()'::regprocedure);
  start_pos:=strpos(def,'  if active_assignment_id is null then');
  end_pos:=strpos(def,'  new.progress_percent := 100;');
  if start_pos=0 or end_pos<=start_pos then raise exception 'Unexpected Foundations enrollment guard';end if;
  def:=substr(def,1,start_pos-1)||substr(def,end_pos);
  execute replace(def,'and assignment.ended_at is null','and assignment.ended_at is null and coalesce(to_jsonb(assignment)->>''assignment_kind'',''primary'')=''primary''');
  def:=pg_get_functiondef('private.ruined_require_completed_foundation_enrollment()'::regprocedure);
  if strpos(def,'and enrollment.completion_circle_assignment_id is not null')=0 or strpos(def,'if not has_completed_enrollment then')=0 then
    raise exception 'Unexpected Foundations lifecycle proof guard'; end if;
  def:=replace(def,'and enrollment.completion_circle_assignment_id is not null','');
  execute replace(def,'if not has_completed_enrollment then','if not has_completed_enrollment then
    if exists(select 1 from private.foundations_graduations where member_id=new.member_id) then return new; end if;');
  def:=pg_get_functiondef('private.ruined_require_foundation_lifecycle_projection()'::regprocedure);
  if strpos(def,'and enrollment.completion_circle_assignment_id is not null')=0 then raise exception 'Unexpected projection guard';end if;
  execute replace(def,'and enrollment.completion_circle_assignment_id is not null','');
  def:=pg_get_functiondef('private.ruined_queue_foundation_completion_work()'::regprocedure);
  execute replace(def,'Your Foundation is complete. Your Circle and next steps are ready in My Ruined.','You completed Foundations. We will share your Circle and upcoming calls by email.');
  -- A scoped administrator can also confirm off-platform/makeup work when a digital enrollment exists.
  def:=pg_get_functiondef('private.ruined_attest_foundations_graduation(uuid,uuid,uuid,text)'::regprocedure);
  start_pos:=strpos(def,'  if exists(select 1 from public.foundation_enrollments');
  end_pos:=strpos(def,'  select registration.id, binding.cohort_month');
  if start_pos=0 or end_pos<=start_pos then raise exception 'Unexpected attestation guard';end if;
  def:=substr(def,1,start_pos-1)||substr(def,end_pos);
  def:=replace(def,'or previous.foundations_state = ''completed'' or (previous.billing_state <> ''active'' and not complimentary)',
    'or (coalesce(private.ruined_member_shared_billing_state(target_member_id),previous.billing_state) <> ''active'' and not complimentary and not private.ruined_lock_member_operator_funding(target_member_id))');
  def:=replace(def,'  values (target_member_id,''foundations'',previous.foundations_state,''completed'',''live_cohort_graduation_attested'',',
    '  select target_member_id,''foundations'',previous.foundations_state,''completed'',''live_cohort_graduation_attested'',');
  def:=replace(def,'    ''ops'',actor_id,audit_key || '':foundations'',evidence);',
    '    ''ops'',actor_id,audit_key || '':foundations'',evidence where previous.foundations_state<>''completed'';');
  execute def;
end $migration$;

create function private.ruined_graduation_task(target uuid, task_kind text, task_key text, task_title text, task_detail text, owner_email text)
returns void language plpgsql security definer set search_path='' as $$
declare owner_id uuid; task_id uuid; reopened bigint;
begin
  select u.auth_user_id into owner_id from public.platform_users u
  join public.people p on p.id=u.person_id and p.status='active'
  where u.status='active' and u.email_normalized=owner_email and exists(select 1 from public.platform_role_grants role
    where role.auth_user_id=u.auth_user_id and role.role_slug='ops_admin' and role.revoked_at is null);
  if owner_id is null then raise exception 'No active Operations owner for %',owner_email; end if;
  insert into public.operator_tasks(member_id,task_type,title,description,assigned_to_auth_user_id,created_by_type,idempotency_key)
  values(target,task_kind,task_title,task_detail,owner_id,'system',task_key)
  on conflict(idempotency_key) where idempotency_key is not null do nothing returning id into task_id;
  if task_id is not null then
    insert into public.operator_task_events(operator_task_id,event_type,next_status,actor_type,evidence,dedupe_key)
    values(task_id,'created','open','system',jsonb_build_object('source','foundations_graduation'),task_key||':created');
  elsif task_kind='foundations.circle_leader' then
    update public.operator_tasks set status='open',assigned_to_auth_user_id=owner_id,completed_at=null,blocked_reason=null,
      updated_at=statement_timestamp(),version=version+1 where idempotency_key=task_key and status='completed' returning id,version into task_id,reopened;
    if found then
      insert into public.operator_task_events(operator_task_id,event_type,previous_status,next_status,actor_type,evidence,dedupe_key)
      values(task_id,'state_changed','completed','open','system','{"source":"circle_leader_needed"}',task_key||':reopen:'||reopened);
    end if;
  end if;
end $$;

create function private.ruined_graduation_finish_task(task_key text)
returns void language plpgsql security definer set search_path='' as $$
declare task public.operator_tasks%rowtype;
begin
  select * into task from public.operator_tasks where idempotency_key=task_key for update;
  if found and task.status in ('open','in_progress','blocked') then
    update public.operator_tasks set status='completed',completed_at=statement_timestamp(),blocked_reason=null,
      updated_at=statement_timestamp(),version=version+1 where id=task.id;
    insert into public.operator_task_events(operator_task_id,event_type,previous_status,next_status,actor_type,evidence,dedupe_key)
    values(task.id,'completed',task.status,'completed','system','{"source":"foundations_graduation"}',task_key||':resolved:'||(task.version+1)::text)
    on conflict(dedupe_key) do nothing;
  end if;
end $$;

-- One pass per registration. Automatic completion requires current evidence.
-- An explicit administrator confirmation can cover a verified off-platform course or approved makeup.
create function private.ruined_reconcile_graduation(target uuid, f04 uuid, historical boolean default false)
returns text language plpgsql security definer set search_path='' as $$
declare
  roster record; life public.member_lifecycle%rowtype; basis text; due_at timestamptz; placed boolean;
  review_key text:='graduation:review:'||target::text||':'||f04::text; attested boolean; credited boolean;
begin
  select r.id as registration_id,r.person_id,e.ends_at,b.cohort_month into roster from public.experiences e
    join private.member_email_cadence_event_bindings b on b.experience_id=e.id and b.kind='foundations_04'
      and b.track='members' and b.cohort_month is not null
    join public.experience_registrations r on r.experience_id=e.id and r.member_id=target and r.status='registered'
    where e.id=f04 and e.status in ('published','completed') and e.cancelled_at is null and e.ends_at<=statement_timestamp()
    for share of e,b,r;
  if not found then return 'unavailable';end if;
  perform id from public.ruined_members where id=target and deleted_at is null for update;
  if not found then return 'unavailable';end if;
  if exists(select 1 from private.foundations_graduations where member_id=target) then return 'recorded';end if;
  select * into life from public.member_lifecycle where member_id=target for update;
  if not found or life.account_state<>'active' or life.standing_state<>'active' or life.administrative_onboarding_state<>'completed'
     or life.program_state not in ('active','onboarding') or not private.ruined_member_profile_released(target)
     or (coalesce(private.ruined_member_shared_billing_state(target),life.billing_state)<>'active'
       and not private.ruined_lock_member_complimentary_funding(target) and not private.ruined_lock_member_operator_funding(target))
     or not exists(select 1 from public.platform_users u join public.people person on person.id=u.person_id and person.status='active'
       join public.platform_role_grants g on g.auth_user_id=u.auth_user_id
       and g.role_slug='member' and g.revoked_at is null where u.status='active' and u.member_id=target and u.person_id=roster.person_id)
    then return 'unavailable';end if;
  select exists(select 1 from private.foundations_graduation_attestations a where a.member_id=target and a.experience_id=f04) into attested;
  -- Founders receive standing invitations to every cohort as staff. Only an
  -- explicit confirmation makes one of those calls their own graduation.
  if not attested and exists(select 1 from public.circle_member_assignments seat join public.platform_users u on u.member_id=seat.member_id and u.status='active'
    join public.platform_role_grants g on g.auth_user_id=u.auth_user_id and g.role_slug='ops_admin' and g.revoked_at is null
    where seat.member_id=target and seat.circle_id='e140cf3c-dd56-4164-b7e4-6c97fbd39d3e'::uuid
      and coalesce(to_jsonb(seat)->>'assignment_kind','primary')='primary' and seat.assigned_at<=statement_timestamp()) then return 'staff_guest';end if;
  select coalesce((select a.event_type in ('attended','credited') from public.experience_attendance_events a
    where a.experience_id=f04 and a.person_id=roster.person_id and a.occurred_at<=statement_timestamp()
    order by a.occurred_at desc,a.id desc limit 1),false) into credited;
  if historical and not attested then raise exception 'Historical graduation requires the original operator confirmation';end if;
  due_at:=greatest(roster.ends_at,((roster.ends_at at time zone 'America/Denver')::date + time '19:00') at time zone 'America/Denver');
  if credited then
    -- Legacy enrollments have a versioned unit contract and explicit member requirements.
    update public.foundation_enrollments fe set status='completed', completed_at=statement_timestamp(),updated_at=statement_timestamp(),progress_percent=100
    from public.foundation_versions v join public.foundation_programs program on program.id=v.foundation_program_id
    where fe.member_id=target and fe.status='in_progress' and v.id=fe.foundation_version_id and program.slug='ruined-foundations'
      and exists(select 1 from public.foundation_units u where u.foundation_version_id=v.id and u.is_required and u.unit_slug=v.configuration->>'final_unit_slug')
      and not exists(select 1 from public.foundation_units u where u.foundation_version_id=v.id and u.is_required
        and not exists(select 1 from public.foundation_unit_progress p where p.enrollment_id=fe.id and p.unit_id=u.id and p.status='completed'))
      and not exists(select 1 from jsonb_array_elements_text(coalesce(v.configuration->'required_member_requirements','["timeline","future_letter"]')) required(slug)
        where not exists(select 1 from public.member_foundation_requirement_completions evidence where evidence.foundation_enrollment_id=fe.id
          and evidence.member_id=target and evidence.requirement_slug=required.slug and evidence.state='completed'
          and not exists(select 1 from public.member_foundation_requirement_completions revoked where revoked.supersedes_completion_id=evidence.id and revoked.state='revoked')));
  end if;
  if attested then basis:='operator_confirmation';
  elsif credited and exists(select 1 from public.foundation_enrollments fe join public.foundation_versions v on v.id=fe.foundation_version_id
    join public.foundation_programs p on p.id=v.foundation_program_id and p.slug='ruined-foundations'
    where fe.member_id=target and fe.status='completed' and fe.completed_at<=statement_timestamp()) then basis:='course_completion';
  elsif credited and exists(select 1 from public.member_practice_work w where w.member_id=target and w.letter_kept_at<=statement_timestamp())
    and (select count(*) from private.ruined_complete_practice_timeline_entries(target))>=3
    and 4=(select count(distinct binding.kind) from private.member_email_cadence_event_bindings binding
      join public.experiences e on e.id=binding.experience_id and e.status in ('published','completed') and e.cancelled_at is null and e.ends_at<=statement_timestamp()
      join public.experience_registrations r on r.experience_id=e.id and r.member_id=target and r.status='registered'
      join lateral (select a.event_type from public.experience_attendance_events a where a.experience_id=e.id and a.person_id=r.person_id and a.occurred_at<=statement_timestamp()
        order by a.occurred_at desc,a.id desc limit 1) attend on attend.event_type in ('attended','credited')
      where binding.track='members' and binding.cohort_month=roster.cohort_month
      and binding.kind in ('foundations_01','foundations_02','foundations_03','foundations_04')) then basis:='live_practice';
  else
    if due_at<=statement_timestamp() then
      perform private.ruined_graduation_task(target,'foundations.graduation_review',review_key,'Review Foundations graduation',
        'Check this member’s completed work, attendance, and any approved makeup. Open the Foundations 04 roster to confirm verified graduation. /ops/experiences/'||f04::text,'libby@theruinedproject.com');
    end if;
    return 'awaiting_evidence';
  end if;
  insert into private.foundations_graduations(member_id,experience_id,registration_id,basis) values(target,f04,roster.registration_id,basis);
  update public.member_lifecycle set foundations_state='completed',program_state='active',updated_at=statement_timestamp(),version=version+1
    where member_id=target and (foundations_state<>'completed' or program_state<>'active');
  insert into public.member_state_history(member_id,dimension,previous_state,next_state,source,reason_code,metadata,dedupe_key)
    select target,dimension,previous_state,next_state,'system','foundations_graduation_verified',jsonb_build_object('experience_id',f04,'basis',basis),
      'graduation:'||target::text||':'||dimension
    from (values('foundations',life.foundations_state,'completed'),('program',life.program_state,'active')) changes(dimension,previous_state,next_state)
    where previous_state<>next_state;
  perform private.ruined_graduation_finish_task(review_key);
  select exists(select 1 from public.circle_member_assignments a join public.circles c on c.id=a.circle_id and c.status='active'
    where a.member_id=target and a.ended_at is null and a.assigned_at<=statement_timestamp() and c.activated_at<=statement_timestamp()
      and (c.ends_at is null or c.ends_at>=statement_timestamp()) and coalesce(to_jsonb(a)->>'assignment_kind','primary')='primary') into placed;
  if not placed then perform private.ruined_graduation_task(target,'foundations.circle_placement','graduation:placement:'||target::text,'Assign a Circle',
    'Choose the member’s primary Circle and confirm its leader and upcoming calls in Operations.','libby@theruinedproject.com');end if;
  -- A completed historical cohort already in a Circle receives its placement letter only.
  if not historical or not placed then
    insert into private.graduation_messages(member_id,kind,due_at) values(target,'graduation',due_at) on conflict do nothing;
  end if;
  return 'graduated';
end $$;

create function private.ruined_reconcile_primary_placement(assignment_key bigint)
returns text language plpgsql security definer set search_path='' as $$
declare a record; has_graduated boolean; previous_circle boolean; placement_kind text;
begin
  select assignment.id,assignment.member_id,assignment.circle_id,assignment.assigned_at into a
    from public.circle_member_assignments assignment join public.circles c on c.id=assignment.circle_id
    where assignment.id=assignment_key and assignment.ended_at is null and assignment.assigned_at<=statement_timestamp()
      and coalesce(to_jsonb(assignment)->>'assignment_kind','primary')='primary' and c.status='active' and c.activated_at<=statement_timestamp()
      and (c.ends_at is null or c.ends_at>=statement_timestamp()) for share of assignment,c;
  if not found then return 'inactive';end if;
  perform id from public.ruined_members where id=a.member_id and deleted_at is null for update;
  if not found then return 'inactive';end if;
  select exists(select 1 from private.foundations_graduations where member_id=a.member_id) into has_graduated;
  select exists(select 1 from public.circle_member_assignments prior where prior.member_id=a.member_id and prior.circle_id<>a.circle_id
    and prior.ended_at is not null and prior.ended_at<=a.assigned_at and coalesce(to_jsonb(prior)->>'assignment_kind','primary')='primary') into previous_circle;
  if not has_graduated and not previous_circle and not exists(select 1 from public.member_lifecycle l where l.member_id=a.member_id
    and l.foundations_state='completed' and l.account_state='active' and l.standing_state='active') then return 'awaiting_graduation';end if;
  if has_graduated then
    perform private.ruined_graduation_finish_task('graduation:placement:'||a.member_id::text);
    perform private.ruined_graduation_task(a.member_id,'foundations.graduation_gift','graduation:gift:'||a.member_id::text,
      'Fulfill Foundations graduation gift','Confirm the shipping address and fulfill the graduation poster and printout together. Record shipment or handoff before completing this task.','taelor@theruinedproject.com');
  end if;
  placement_kind:=case when previous_circle then 'transfer' else 'placement' end;
  insert into private.graduation_messages(member_id,kind,assignment_id,due_at)
    values(a.member_id,placement_kind,a.id,statement_timestamp()) on conflict do nothing;
  return placement_kind;
end $$;
revoke all on function private.ruined_graduation_task(uuid,text,text,text,text,text), private.ruined_graduation_finish_task(text),
 private.ruined_reconcile_graduation(uuid,uuid,boolean), private.ruined_reconcile_primary_placement(bigint) from public,anon,authenticated,service_role;
grant execute on function private.ruined_reconcile_graduation(uuid,uuid,boolean),private.ruined_reconcile_primary_placement(bigint),
 private.ruined_graduation_task(uuid,text,text,text,text,text),private.ruined_graduation_finish_task(text) to service_role;
grant select on private.graduation_workflow_start,private.foundations_graduations to service_role;
grant select,insert,update on private.graduation_checks to service_role;
grant select,update on private.graduation_messages to service_role;

-- Resolve the two former design-review tasks now that the workflows have approved rules.
select private.ruined_graduation_finish_task('cade-communications-20261021:foundations-completion');
select private.ruined_graduation_finish_task('cade-communications-20261021:circle-reveal');

create function private.erase_graduation_email_content() returns trigger language plpgsql security definer set search_path='' as $$
begin
  update private.graduation_messages set delivery_payload=null,status=case when status='sent' then status else 'cancelled' end,last_error='account_deleted'
    where member_id=new.id; return new;
end $$;
create trigger erase_graduation_email_content after update of deleted_at on public.ruined_members
  for each row when(old.deleted_at is null and new.deleted_at is not null) execute function private.erase_graduation_email_content();
revoke all on function private.erase_graduation_email_content() from public,anon,authenticated;
commit;
