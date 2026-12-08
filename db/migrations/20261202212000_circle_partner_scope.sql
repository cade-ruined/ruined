begin;
set local lock_timeout = '10s';
select pg_advisory_xact_lock(hashtext('ruined-platform-migration-runner'));

drop policy accountability_partner_assignments_select_self on public.accountability_partner_assignments;
create policy accountability_partner_assignments_select_self on public.accountability_partner_assignments
  for select to authenticated using (
    private.ruined_current_active_access_member_id() in (member_one_id, member_two_id)
    and private.ruined_current_circle_seat_is_revealed(circle_id)
  );

commit;
