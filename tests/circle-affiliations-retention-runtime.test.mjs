import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const founders = "e140cf3c-dd56-4164-b7e4-6c97fbd39d3e";
const source = (name) => readFile(new URL(`../db/migrations/${name}.sql`, import.meta.url), "utf8");

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  const ash = randomUUID(), other = randomUUID(), founder = randomUUID(), member = randomUUID(), admin = randomUUID();
  await db.exec(`
    create schema private; create role anon; create role authenticated;
    grant usage on schema private to authenticated;
    create table circles(id uuid primary key,name text,created_at timestamptz default now(),status text default 'forming',
      starts_at timestamptz,activated_at timestamptz,activated_by_auth_user_id uuid,ends_at timestamptz,
      constraint circles_status_check check(status in ('forming','active','completed','archived')));
    create table ruined_members(id uuid primary key,person_id uuid,deleted_at timestamptz);
    create table platform_users(auth_user_id uuid primary key,member_id uuid,person_id uuid,status text);
    create table platform_role_grants(auth_user_id uuid,role_slug text,revoked_at timestamptz);
    create table member_lifecycle(member_id uuid primary key,account_state text,foundations_state text);
    create table circle_member_assignments(id bigint generated always as identity primary key,member_id uuid,circle_id uuid,
      assigned_at timestamptz default now(),ended_at timestamptz,end_reason text);
    create unique index circle_member_assignments_one_active_idx on circle_member_assignments(member_id) where ended_at is null;
    create table member_circle_reveal_grants(circle_member_assignment_id bigint,member_id uuid,circle_id uuid,revoked_at timestamptz,granted_at timestamptz default now());
    create table foundation_enrollments(completion_circle_assignment_id bigint,status text,completed_at timestamptz);
    create table accountability_partner_assignments(circle_id uuid,member_one_id uuid,member_two_id uuid);
    create table primary_work(assignment_id bigint);
    create table supporter_departures(assignment_id bigint);
    create function private.ruined_queue_circle_assignment_work() returns trigger language plpgsql as $$begin
      insert into public.primary_work values(new.id); return new; end$$;
    create function private.ruined_end_supporter_on_circle_departure() returns trigger language plpgsql as $$begin
      insert into public.supporter_departures values(new.id); return new; end$$;
    create trigger circle_member_assignments_end_supporter after update of ended_at on circle_member_assignments
      for each row execute function private.ruined_end_supporter_on_circle_departure();
    create function private.ruined_current_active_access_member_id() returns uuid language sql stable as $$
      select nullif(current_setting('test.member_id',true),'')::uuid$$;
    create function private.ruined_guard_circle_activation_audit() returns trigger language plpgsql as $$begin return new;end$$;
    create trigger circle_activation before insert or update on circles for each row execute function private.ruined_guard_circle_activation_audit();
    alter table circle_member_assignments enable row level security;
    alter table accountability_partner_assignments enable row level security;
    create policy circle_member_assignments_select_self on circle_member_assignments for select to authenticated using(true);
    create policy accountability_partner_assignments_select_self on accountability_partner_assignments for select to authenticated using(true);
    grant select on circle_member_assignments,accountability_partner_assignments to authenticated;
  `);
  for (const [id, name] of [[founders,"Founders"],[ash,"Ash"],[other,"Birch"]]) {
    await db.query("insert into circles(id,name,status,starts_at,activated_at) values($1,$2,'active',now()-interval '2 days',now()-interval '2 days')", [id,name]);
  }
  for (const id of [founder,member,admin]) {
    await db.query("insert into ruined_members values($1,$1,null)",[id]);
    await db.query("insert into platform_users values($1,$1,$1,'active')",[id]);
    await db.query("insert into platform_role_grants values($1,'member',null)",[id]);
    await db.query("insert into member_lifecycle values($1,'active','in_progress')",[id]);
  }
  await db.query("insert into platform_role_grants values($1,'ops_admin',null)",[admin]);
  const oldFounder = (await db.query("insert into circle_member_assignments(member_id,circle_id,ended_at) values($1,$2,now()-interval '1 day') returning id",[founder,founders])).rows[0].id;
  const primary = (await db.query("insert into circle_member_assignments(member_id,circle_id) values($1,$2) returning id",[founder,ash])).rows[0].id;
  // References outside these security/retention paths are compiled only when
  // called. The two complete migrations still execute, including all policies.
  await db.exec("set check_function_bodies=off");
  await db.exec(await source("20261202211000_circle_affiliations_and_retention"));
  await db.exec(await source("20261202212000_circle_partner_scope"));
  await db.exec("set check_function_bodies=on");
  const seat = async (memberId,circleId,kind="primary",engine=db) => (await engine.query(
    "insert into circle_member_assignments(member_id,circle_id,assignment_kind) values($1,$2,$3) returning id",
    [memberId,circleId,kind])).rows[0].id;
  const asMember = async (id,query) => {
    await db.query("select set_config('test.member_id',$1,false)",[id]);
    await db.exec("set role authenticated");
    try { return await db.query(query); } finally { await db.exec("reset role"); }
  };
  return {db,ash,other,founder,member,admin,primary,oldFounder,seat,asMember};
}

test("both migrations preserve Ash primary seats and allow only eligible additional seats",async t=>{
  const f=await fixture(t);
  assert.deepEqual((await f.db.query("select id,circle_id,assignment_kind from circle_member_assignments where ended_at is null")).rows,
    [{id:f.primary,circle_id:f.ash,assignment_kind:"primary"}]);
  await assert.rejects(f.seat(f.member,f.other,"affiliation"),/founder or active member administrator/);
  await f.seat(f.founder,f.other,"affiliation");
  await f.seat(f.admin,f.other,"affiliation");
  await assert.rejects(f.seat(f.founder,f.other,"affiliation"),error=>error.code==="23505");
  await assert.rejects(f.seat(f.founder,f.other),error=>error.code==="23505");
  await assert.rejects(f.seat(f.member,founders),/Use Add founder or admin/);
  assert.equal((await f.db.query("select count(*)::int as n from primary_work")).rows[0].n,0,"additional seats do not enqueue graduation or placement work");
  await f.db.query("update platform_role_grants set revoked_at=now() where auth_user_id=$1 and role_slug='ops_admin'",[f.admin]);
  assert.equal((await f.db.query("select private.ruined_circle_seat_is_revealed($1,$2) as visible",[f.admin,f.other])).rows[0].visible,false);
});

test("seat-specific RLS keeps additional access separate from an unrevealed primary Circle",async t=>{
  const f=await fixture(t);
  await f.seat(f.founder,f.other,"affiliation");
  await f.db.query("insert into accountability_partner_assignments values($1,$2,$3),($4,$2,$3)",[f.ash,f.founder,f.member,f.other]);
  assert.deepEqual((await f.asMember(f.founder,"select circle_id from circle_member_assignments")).rows,[{circle_id:f.other}]);
  assert.deepEqual((await f.asMember(f.founder,"select circle_id from accountability_partner_assignments")).rows,[{circle_id:f.other}]);
  await f.db.query("insert into member_circle_reveal_grants(circle_member_assignment_id,member_id,circle_id) values($1,$2,$3)",[f.primary,f.founder,f.ash]);
  assert.equal((await f.asMember(f.founder,"select count(*)::int as n from circle_member_assignments")).rows[0].n,2);
  await f.db.query("update member_circle_reveal_grants set revoked_at=now()");
  assert.equal((await f.asMember(f.founder,"select count(*)::int as n from circle_member_assignments")).rows[0].n,1);
  assert.equal((await f.asMember(f.member,"select count(*)::int as n from circle_member_assignments")).rows[0].n,0);
  await assert.rejects(f.asMember(f.member,`select private.ruined_circle_affiliation_eligible('${f.founder}')`),/permission denied/);
  await assert.rejects(f.asMember(f.member,`insert into circle_member_assignments(member_id,circle_id) values('${f.member}','${f.other}')`),/permission denied/);
});

test("last-seat removal requires a committed decision and a vacant Circle retains its history",async t=>{
  const f=await fixture(t);
  await assert.rejects(f.db.query("update circle_member_assignments set ended_at=now() where id=$1",[f.primary]),/Decide how to keep or close/);
  assert.equal((await f.db.query("select ended_at from circle_member_assignments where id=$1",[f.primary])).rows[0].ended_at,null);
  await f.db.transaction(async tx=>{
    await tx.query("update circle_member_assignments set ended_at=now() where id=$1",[f.primary]);
    await tx.query("update circles set status='vacant',ends_at=now() where id=$1",[f.ash]);
  });
  assert.equal((await f.db.query("select status from circles where id=$1",[f.ash])).rows[0].status,"vacant");
  assert.equal((await f.db.query("select count(*)::int as n from circle_member_assignments where circle_id=$1",[f.ash])).rows[0].n,1);
  await f.db.transaction(async tx=>{
    await f.seat(f.member,f.ash,"primary",tx);
    await tx.query("update circles set status='active',ends_at=null where id=$1",[f.ash]);
  });
  assert.equal((await f.db.query("select count(*)::int as n from circle_member_assignments where circle_id=$1",[f.ash])).rows[0].n,2);
});

test("affiliation promotion preserves leadership only when a primary seat replaces it atomically",async t=>{
  const f=await fixture(t),affiliation=await f.seat(f.admin,f.other,"affiliation");
  await assert.rejects(f.db.query("update circle_member_assignments set ended_at=now(),end_reason='primary_placement' where id=$1",[affiliation]),/continued Circle placement requires/);
  await f.db.transaction(async tx=>{
    await tx.query("update circle_member_assignments set ended_at=now(),end_reason='primary_placement' where id=$1",[affiliation]);
    await f.seat(f.admin,f.other,"primary",tx);
  });
  assert.equal((await f.db.query("select count(*)::int as n from supporter_departures")).rows[0].n,0);
  assert.equal((await f.db.query("select count(*)::int as n from primary_work")).rows[0].n,1);
});
