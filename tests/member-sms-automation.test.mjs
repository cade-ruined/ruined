import { installCircleRevealFunction } from "./helpers/circle-reveal-fixture.mjs";
import assert from "node:assert/strict";
import { installMemberSmsFundingFixture } from "./helpers/member-sms-funding-fixture.mjs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { configuration, id, sid, loader, read, installMemberSmsTemplateFixture } from "./helpers/member-sms-fixture.mjs";
import { installCurrentOperatorFundingFunctions } from "./helpers/operator-funding-fixture.mjs";

// Lazy fragments reproduce postgres-js nested SQL without opening a network client.
function sqlBridge(engine, testClock = () => null) {
  class Query {
    constructor(strings, values) { this.strings = strings; this.values = values; }
    compile(parameters) {
      let query = this.strings[0];
      this.values.forEach((value, index) => {
        if (value instanceof Query) query += value.compile(parameters);
        else { parameters.push(value instanceof Date ? value.toISOString() : value); query += `$${parameters.length}`; }
        query += this.strings[index + 1];
      });
      return query;
    }
    then(resolve, reject) {
      const parameters = [];
      let query = this.compile(parameters);
      if (testClock() && query.includes("statement_timestamp()")) {
        parameters.push(testClock());
        query = query.replaceAll("statement_timestamp()", `$${parameters.length}::timestamptz`);
      }
      return engine.query(query, parameters).then(result => result.rows).then(resolve, reject);
    }
  }
  const sql = (strings, ...values) => new Query(strings, values);
  sql.json = JSON.stringify;
  sql.begin = run => engine.transaction(tx => run(sqlBridge(tx, testClock)));
  return sql;
}

test("SMS automation requires two deliberate switches, valid activation time, provider config and cron authorization", async () => {
  const model = loader()("src/lib/communications/member-sms-automation-model.ts");
  for (const value of ["", "yesterday", "2026-10-08", "2026-02-30T10:00:00Z", "2026-10-08T10:00:00-06:00"]) {
    assert.equal(model.readMemberSmsAutomationConfiguration({ MEMBER_SMS_AUTOMATION_ACTIVATED_AT: value }).ready, false);
  }
  for (const env of [{}, { MEMBER_SMS_ENABLED: "true" }, { MEMBER_SMS_AUTOMATION_ENABLED: "true" },
    { ...configuration(), MEMBER_SMS_ENABLED: "true", MEMBER_SMS_AUTOMATION_ENABLED: "true" }]) {
    const load = loader(env, { "@/lib/database/server": { getApplicationDatabase: () => assert.fail("Disabled worker read database") } });
    assert.equal((await load("src/lib/communications/member-sms-automation.ts").runMemberSmsAutomation()).skipped,
      env.MEMBER_SMS_ENABLED && env.MEMBER_SMS_AUTOMATION_ENABLED ? "unconfigured" : "disabled");
  }
  const route = loader({ CRON_SECRET: "fixture-cron" }, {
    "@/lib/communications/member-sms-automation": { runMemberSmsAutomation: () => ({ enabled: false, skipped: "disabled" }) },
  })("app/api/internal/communications/member-sms/route.ts");
  for (const authorization of ["", "Bearer wrong", "fixture-cron"]) {
    assert.equal((await route.GET(new Request("https://example.test/cron", { headers: { authorization } }))).status, 401);
  }
  const response = await route.GET(new Request("https://example.test/cron", { headers: { authorization: "Bearer fixture-cron" } }));
  assert.equal(response.status, 200); assert.match(response.headers.get("cache-control"), /no-store/);
  assert.equal(JSON.parse(read("vercel.json")).crons.find(row => row.path === "/api/internal/communications/member-sms").schedule, "*/5 * * * *");
});

test("durable SMS automation exercises current calendar access and no-retry behavior in isolated PostgreSQL", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create schema private;
    create table ruined_members(id uuid primary key,person_id uuid,membership_state text,deleted_at timestamptz);
    create table people(id uuid primary key,status text);
    create table person_private_profiles(person_id uuid primary key,mobile_e164 text);
    create table person_email_addresses(person_id uuid,email_normalized text,is_primary boolean,retired_at timestamptz,verification_state text);
    create table platform_users(auth_user_id uuid primary key,member_id uuid,person_id uuid,status text,email_normalized text);
    create table platform_role_grants(id uuid primary key default gen_random_uuid(),auth_user_id uuid,role_slug text,revoked_at timestamptz,granted_at timestamptz default statement_timestamp()-interval '2 days');
    create table member_lifecycle(member_id uuid primary key,account_state text,administrative_onboarding_state text,
      billing_state text,cancellation_effective_at timestamptz,foundations_state text,program_state text,standing_state text,current_progression_level_slug text);
    create table member_registration_access(member_id uuid primary key,profile_activated_at timestamptz);
    create table member_consents(id bigint generated always as identity primary key,member_id uuid,consent_type text,
      policy_version text,decision text,accepted_at timestamptz,source text,actor_auth_user_id uuid,evidence jsonb,dedupe_key text unique);
    create table circles(id uuid primary key,status text,activated_at timestamptz,ends_at timestamptz);
    create table circle_member_assignments(id bigint generated always as identity primary key,member_id uuid,circle_id uuid,ended_at timestamptz,assigned_at timestamptz);
    create table membership_blocks(id uuid primary key,status text,activated_at timestamptz,ends_at timestamptz);
    create table block_circle_assignments(id uuid primary key default gen_random_uuid(),circle_id uuid,block_id uuid,ended_at timestamptz,assigned_at timestamptz);
    create table private.member_email_cadence_event_bindings(experience_id uuid primary key,kind text,track text default 'members');
    create table experiences(id uuid primary key,title text,timezone text,kind text,visibility text,circle_id uuid,block_id uuid,
      progression_level_slug text,registration_mode text,status text,starts_at timestamptz,cancelled_at timestamptz);
    create table experience_registrations(id uuid primary key default gen_random_uuid(),experience_id uuid,person_id uuid,member_id uuid,status text,source text default 'member');
    create table integration_entity_links(id uuid primary key default gen_random_uuid(),provider text,local_entity_type text,
      local_entity_id text,external_entity_type text,livemode boolean,metadata jsonb);`);
  const profileMigration = read("db/migrations/20260930140000_member_registration_access.sql");
  const start = profileMigration.indexOf("create function private.ruined_member_profile_released(");
  await db.exec(profileMigration.slice(start, profileMigration.indexOf("$$;", start) + 3));
  await installCurrentOperatorFundingFunctions(db);
  await installMemberSmsFundingFixture(db);
  await installCircleRevealFunction(db);
  await db.exec(read("db/migrations/20261008220000_member_sms_transport.sql"));
  await db.exec(read("db/migrations/20261008230000_member_sms_automation.sql"));
  await db.exec(read("db/migrations/20261102201731_member_sms_body_snapshot.sql"));
  await db.exec(read("db/migrations/20261102231559_member_sms_one_off_reviews.sql"));
  await installMemberSmsTemplateFixture(db);
  let testNow = null;
  const sql = sqlBridge(db, () => testNow), env = { ...configuration(), MEMBER_SMS_ENABLED: "true", MEMBER_SMS_AUTOMATION_ENABLED: "true",
    MEMBER_SMS_AUTOMATION_ACTIVATED_AT: new Date(Date.now() - 60 * 60_000).toISOString(), GOOGLE_COMMUNICATIONS_LIVEMODE: "true" };
  let providerFails = false; const sends = [];
  const load = loader(env, { "@/lib/database/server": { getApplicationDatabase: () => sql },
    twilio: () => ({ messages: { create: async payload => {
      sends.push(payload); if (providerFails) throw new Error("private provider failure"); return { sid: sid(sends.length + 1000) };
    } } }),
  });
  const automation = load("src/lib/communications/member-sms-automation.ts");
  const repo = load("src/lib/communications/member-sms-automation-repository.ts");
  const transport = load("src/lib/communications/member-sms-repository.ts");
  const config = load("src/lib/communications/member-sms-automation-model.ts").readMemberSmsAutomationConfiguration(env);
  let serial = 100;
  const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  async function member() {
    const memberId = id(serial++), personId = id(serial++), authId = id(serial++), phone = `+1202555${String(serial).padStart(4, "0")}`;
    await db.query("insert into ruined_members(id,person_id,membership_state,deleted_at) values($1,$2,'active',null)", [memberId, personId]);
    await db.query("insert into people values($1,'active')", [personId]);
    await db.query("insert into person_private_profiles values($1,$2)", [personId, phone]);
    await db.query("insert into person_email_addresses values($1,'fixture@example.test',true,null,'verified')", [personId]);
    await db.query("insert into platform_users values($1,$2,$3,'active','fixture@example.test')", [authId, memberId, personId]);
    await db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'member')", [authId]);
    await db.query("insert into member_lifecycle values($1,'active','completed','active',null,'completed','active','active',null)", [memberId]);
    return { memberId, personId, authId, phone };
  }
  async function consent(m, acceptedAt = ago(30), overrides = {}) {
    const evidence = { context: "member_communication_preferences_v1", purpose: "membership_updates", channel: "sms",
      destination: m.phone, requested: true, action: "sms_checkbox_checked", marketingConsent: false,
      termsVersion: "membership-text-messages-v1", ...overrides.evidence };
    const result = await db.query(`insert into member_consents(member_id,consent_type,policy_version,decision,accepted_at,source,actor_auth_user_id,evidence)
      values($1,'communications',$2,$3,$4,'member',$5,$6) returning id::text`,
    [m.memberId, overrides.version ?? "membership-reminders-v2", overrides.decision ?? "accepted", acceptedAt, m.authId, JSON.stringify(evidence)]);
    return result.rows[0].id;
  }
  async function event(overrides = {}) {
    const e = { eventId: id(serial++), title: "TIME / SEE", startsAt: ago(-58), timeZone: "America/Denver", ...overrides };
    await db.query(`insert into experiences(id,title,timezone,kind,visibility,registration_mode,status,starts_at)
      values($1,$2,$3,'weekly_call','all_members','none','published',$4)`, [e.eventId, e.title, e.timeZone, e.startsAt]);
    await db.query(`insert into integration_entity_links(provider,local_entity_type,local_entity_id,external_entity_type,livemode,metadata)
      values('google','experience',$1,'meet_space',true,'{"meetingUri":"https://meet.google.com/abc-defg-hij"}')`, [e.eventId]);
    return e;
  }
  async function acceptedConfirmation(m, consentId) {
    await db.query(`insert into private.member_sms_delivery_attempts(member_id,reminder_key,reminder_kind,destination_e164,consent_id,body_sha256,status,twilio_message_sid)
      values($1,$2,'opt_in_confirmation',$3,$4,$5,'accepted',$6)`,
    [m.memberId, `consent:${consentId}`, m.phone, consentId, "0".repeat(64), sid(serial++)]);
  }
  async function standingFounder(m) {
    const circle="e140cf3c-dd56-4164-b7e4-6c97fbd39d3e";
    await db.query("insert into platform_role_grants(auth_user_id,role_slug) values($1,'ops_admin')",[m.authId]);
    await db.query("update member_lifecycle set billing_state='pending' where member_id=$1",[m.memberId]);
    await db.query("insert into circles(id,status,activated_at) values($1,'active',$2) on conflict do nothing",[circle,ago(2880)]);
    await db.query("insert into circle_member_assignments(member_id,circle_id,assigned_at) values($1,$2,$3)",[m.memberId,circle,ago(2880)]);
  }
  async function reset() {
    await db.exec(`truncate private.member_sms_automation_jobs,private.member_sms_delivery_attempts,private.member_sms_inbound_receipts,
      private.member_sms_phone_suppressions,member_consents,ruined_members,people,person_private_profiles,person_email_addresses,platform_users,platform_role_grants,
      member_lifecycle,member_registration_access,circles,circle_member_assignments,membership_blocks,block_circle_assignments,
      experiences,experience_registrations,integration_entity_links,member_complimentary_grants,private.member_email_cadence_event_bindings cascade;`);
    for (const template of load("src/lib/communications/member-sms-template-model.ts").defaultMemberSmsTemplates()) {
      await db.query("insert into private.member_sms_templates(id,body,enabled,notice_minutes) values($1,$2,$3,$4)",
        [template.id, template.body, template.enabled, template.noticeMinutes]);
    }
    sends.length = 0; providerFails = false; testNow = null;
  }
  async function nextReminder() {
    await repo.enqueueMemberSmsAutomation(sql, config);
    const job = await repo.claimMemberSmsAutomationJob(sql);
    assert.ok(job);
    const input = await repo.memberSmsAutomationReminder(sql, job);
    return { job, input, options: { guard: tx => repo.validateMemberSmsAutomationOccurrence(tx, input, config) } };
  }

  await t.test("confirmation is for fresh exact v2 evidence; preactivation, old, withdrawn and old versions do not enroll", async () => {
    await reset();
    const fresh = await member(); const consentId = await consent(fresh, ago(1));
    await db.query("update ruined_members set membership_state='pending' where id=$1", [fresh.memberId]);
    await db.query("update member_lifecycle set account_state='provisional',billing_state='pending' where member_id=$1", [fresh.memberId]);
    for (const settings of [{ acceptedAt: ago(90) }, { acceptedAt: ago(12) }, { version: "membership-reminders-v1" }, { decision: "withdrawn" }]) {
      const m = await member(); await consent(m, settings.acceptedAt ?? ago(1), settings);
    }
    const result = await automation.runMemberSmsAutomation();
    assert.equal(result.queued, 1); assert.equal(result.accepted, 1);
    assert.match(sends[0].body, /You opted in/);
    assert.equal((await db.query("select reminder_key from private.member_sms_delivery_attempts")).rows[0].reminder_key, `consent:${consentId}`);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0);
  });
  await t.test("current operator funding works without Stripe and only the standing team receives unrostered private calls", async () => {
    await reset(); const m=await member(); await consent(m); await standingFounder(m); const e=await event();
    await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
    const [funding]=(await db.query("select private.ruined_member_has_complimentary_funding($1) as eligible",[m.memberId])).rows;
    assert.equal(funding.eligible,true,"the shipped complimentary predicate already composes operator funding");
    const result=await automation.runMemberSmsAutomation(); assert.equal(result.accepted,1); assert.equal(sends.length,2);
    assert.equal((await db.query("select count(*)::int n from experience_registrations")).rows[0].n,0);
    await reset(); const operator=await member(); await consent(operator); await standingFounder(operator);
    await db.query("delete from circle_member_assignments where member_id=$1",[operator.memberId]);
    const privateCall=await event(); await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[privateCall.eventId]);
    await automation.runMemberSmsAutomation(); assert.equal(sends.length,0,"ops_admin alone is not a private-call invitation");
  });
  await t.test("standing team reminders preserve roster choices and public/external registration requirements", async () => {
    for (const status of ["cancelled","waitlisted","attended"]) {
      await reset(); const m=await member(); await consent(m); await standingFounder(m); const e=await event();
      await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      await db.query("insert into experience_registrations(experience_id,person_id,status) values($1,$2,$3)",[e.eventId,m.personId,status]);
      await automation.runMemberSmsAutomation(); assert.equal(sends.length,0);
    }
    for (const [visibility,mode] of [["public","internal"],["all_members","external"]]) {
      await reset(); const m=await member(); await consent(m); await standingFounder(m); const e=await event();
      await db.query("update experiences set visibility=$2,registration_mode=$3 where id=$1",[e.eventId,visibility,mode]);
      await automation.runMemberSmsAutomation(); assert.equal(sends.length,0);
    }
  });
  await t.test("queued standing team reminders recheck revoked funding, invitation, standing and consent", async () => {
    for (const revoke of [
      m=>db.query("update platform_role_grants set revoked_at=clock_timestamp() where auth_user_id=$1 and role_slug='ops_admin'",[m.authId]),
      m=>db.query("update platform_role_grants set revoked_at=clock_timestamp() where auth_user_id=$1 and role_slug='member'",[m.authId]),
      m=>db.query("update member_lifecycle set standing_state='paused' where member_id=$1",[m.memberId]),
      m=>consent(m,ago(0),{decision:"withdrawn"}),
      m=>db.query("insert into private.member_sms_phone_suppressions(phone_e164,latest_message_sid) values($1,$2)",[m.phone,sid(serial++)]),
    ]) {
      await reset(); const m=await member(); const consentId=await consent(m); await acceptedConfirmation(m,consentId); await standingFounder(m);
      const e=await event(); await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      const {input,options}=await nextReminder(); const reservation=await transport.reserveMemberSmsAttempt(sql,input,"fixture",options);
      assert.ok(reservation.attemptId); await revoke(m);
      assert.equal((await transport.dispatchReservedMemberSms(sql,input,reservation,()=>assert.fail("revoked team reminder"),options)).status,"blocked");
    }
  });
  await t.test("Circle transfer and archival preserve a queued founder SMS reminder", async () => {
    await reset();const m=await member();const c=await consent(m);await acceptedConfirmation(m,c);await standingFounder(m);const e=await event();
    await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
    const {input,options}=await nextReminder();const reservation=await transport.reserveMemberSmsAttempt(sql,input,"fixture",options);assert.ok(reservation.attemptId);
    await db.query("update circle_member_assignments set ended_at=clock_timestamp() where member_id=$1",[m.memberId]);
    await db.query("update circles set status='archived',ends_at=clock_timestamp() where id=$1",["e140cf3c-dd56-4164-b7e4-6c97fbd39d3e"]);
    const circle=id(serial++);
    await db.query("insert into circles(id,status,activated_at) values($1,'active',clock_timestamp())",[circle]);
    await db.query("insert into circle_member_assignments(member_id,circle_id,assigned_at) values($1,$2,clock_timestamp())",[m.memberId,circle]);
    let dispatched=0;
    const result=await transport.dispatchReservedMemberSms(sql,input,reservation,async phone=>{assert.equal(phone,m.phone);dispatched++;return sid(serial++);},options);
    assert.equal(result.status,"accepted");assert.equal(dispatched,1);
    assert.equal((await db.query("select count(*)::int n from experience_registrations")).rows[0].n,0);
  });
  await t.test("founder test SMS requires its explicit admin roster and cannot inherit a standing invitation", async () => {
    for (const source of [null,"member","ops"]) {
      await reset(); const m=await member(); await consent(m); await standingFounder(m); const e=await event();
      await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind,track) values($1,'foundations_02','founder_test')",[e.eventId]);
      if (source) await db.query("insert into experience_registrations(experience_id,person_id,member_id,status,source) values($1,$2,$3,'registered',$4)",[e.eventId,m.personId,m.memberId,source]);
      const result=await automation.runMemberSmsAutomation(); assert.equal(result.accepted,source==="ops"?1:0);
    }
    await reset();const m=await member();const c=await consent(m);await acceptedConfirmation(m,c);await standingFounder(m);const e=await event();
    await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
    const {input,options}=await nextReminder();const reservation=await transport.reserveMemberSmsAttempt(sql,input,"fixture",options);assert.ok(reservation.attemptId);
    await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind,track) values($1,'foundations_02','founder_test')",[e.eventId]);
    assert.equal((await transport.dispatchReservedMemberSms(sql,input,reservation,()=>assert.fail("test audience changed"),options)).status,"blocked");
  });
  await t.test("a new standing invitation cannot authorize an existing SMS occurrence", async () => {
    for (const lateEvidence of [
      m=>db.query("update circle_member_assignments set assigned_at=clock_timestamp() where member_id=$1",[m.memberId]),
      m=>db.query("update platform_role_grants set granted_at=clock_timestamp() where auth_user_id=$1 and role_slug='ops_admin'",[m.authId]),
      ()=>db.query("update circles set activated_at=clock_timestamp()"),
    ]) {
      await reset();const m=await member();const c=await consent(m);await acceptedConfirmation(m,c);await standingFounder(m);const e=await event();
      await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      const {input,options}=await nextReminder();const reservation=await transport.reserveMemberSmsAttempt(sql,input,"fixture",options);assert.ok(reservation.attemptId);
      await lateEvidence(m);
      assert.equal((await transport.dispatchReservedMemberSms(sql,input,reservation,()=>assert.fail("late invitation"),options)).status,"blocked");
    }
    await reset();const m=await member();await consent(m);await standingFounder(m);const e=await event();
    await db.query("update experiences set visibility='circle',circle_id=$2 where id=$1",[e.eventId,id(serial++)]);
    await db.query("update circle_member_assignments set assigned_at=clock_timestamp() where member_id=$1",[m.memberId]);
    await automation.runMemberSmsAutomation();assert.equal(sends.length,0,"scope-only standing access also respects its enrollment time");
  });
  await t.test("one hour call reminder includes local time/calendar link and replays never send twice", async () => {
    await reset(); const m = await member(); await consent(m); await event();
    const result = await automation.runMemberSmsAutomation();
    assert.equal(result.accepted, 1); assert.equal(result.confirmationsAccepted, 1); assert.equal(sends.length, 2);
    assert.match(sends[0].body, /You opted in/);
    assert.match(sends[1].body, /TIME \/ SEE starts/); assert.match(sends[1].body, /https:\/\/meet\.google\.com\/abc-defg-hij/); assert.doesNotMatch(sends[1].body, /\/my\/experiences/);
    assert.match(sends[1].body, /M[SD]T/);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0);
  });
  await t.test("optional day-before and short reminders have distinct durable identities and share one consent confirmation", async () => {
    await reset(); const m = await member(); await consent(m); const e = await event({ startsAt: ago(-1438) });
    assert.equal((await automation.runMemberSmsAutomation()).queued, 0, "day-before starts disabled");
    await db.exec("update private.member_sms_templates set enabled=true where id='day_before'");
    await db.query("update private.member_sms_templates set body=$1,effective_at=$2 where id='opt_in_confirmation'", ["Ruined: Your membership texts are ready.", ago(5)]);
    const first = await automation.runMemberSmsAutomation();
    assert.equal(first.accepted, 1); assert.equal(first.confirmationsAccepted, 1); assert.equal(sends.length, 2);
    assert.match(sends[0].body, /^Ruined: Your membership texts are ready\./);
    assert.match(sends[0].body, /Message frequency varies/);
    assert.match(sends[1].body, /is tomorrow at/);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0);
    // Advance only the isolated SQL clock; the call identity and accepted records stay unchanged.
    testNow = new Date(Date.parse(e.startsAt) - 58 * 60000).toISOString();
    const second = await automation.runMemberSmsAutomation();
    assert.equal(second.accepted, 1); assert.equal(second.confirmationsAccepted, 0); assert.equal(sends.length, 3);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0);
    const attempts = (await db.query("select reminder_key from private.member_sms_delivery_attempts where reminder_kind='call_reminder' order by reminder_key")).rows;
    assert.deepEqual(attempts.map(row => row.reminder_key).sort(), [`call:${e.eventId}:${Date.parse(e.startsAt)}:24h`, `call:${e.eventId}:${Date.parse(e.startsAt)}:60m`].sort());
  });
  await t.test("saved short timing and wording apply to future windows without changing the legacy occurrence key", async () => {
    await reset(); const m = await member(); await consent(m); const e = await event({ startsAt: ago(-88) });
    await db.query("update private.member_sms_templates set notice_minutes=90,effective_at=$1,body=$2 where id='call_reminder'", [ago(5), "Ruined: {{call_title}} starts at {{call_time}}. Join: {{call_link}}."]);
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 1);
    assert.match(sends[1].body, /TIME \/ SEE starts at/); assert.doesNotMatch(sends[1].body, /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),/);
    assert.equal((await db.query("select reminder_key from private.member_sms_delivery_attempts where reminder_kind='call_reminder'")).rows[0].reminder_key, `call:${e.eventId}:${Date.parse(e.startsAt)}:60m`);
    await db.query("update private.member_sms_templates set notice_minutes=60,effective_at=$1 where id='call_reminder'", [ago(1)]);
    testNow = new Date(Date.parse(e.startsAt) - 58 * 60000).toISOString();
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0, "editing timing never replays the accepted short reminder");
    assert.equal(sends.length, 2);
  });
  await t.test("confirmation edits hold an older call window only when its confirmation is still needed", async () => {
    await reset(); const m = await member(); await consent(m); await event();
    await db.query("update private.member_sms_templates set effective_at=$1 where id='opt_in_confirmation'", [ago(1)]);
    const held = await automation.runMemberSmsAutomation();
    assert.equal(held.accepted, 0); assert.equal(held.confirmationsAccepted, 0); assert.equal(held.blocked, 1); assert.equal(sends.length, 0);
    await reset(); const confirmed = await member(); const c = await consent(confirmed); await acceptedConfirmation(confirmed,c); await event();
    await db.query("update private.member_sms_templates set effective_at=$1 where id='opt_in_confirmation'", [ago(1)]);
    const ready = await automation.runMemberSmsAutomation();
    assert.equal(ready.accepted, 1); assert.equal(ready.confirmationsAccepted, 0); assert.equal(sends.length, 1);
  });
  await t.test("day-before respects the same explicit Foundations binding and confirmed audience", async () => {
    await reset(); const m = await member(); await consent(m); const e = await event({ startsAt: ago(-1438), title: "Foundations 01" });
    await db.exec("update private.member_sms_templates set enabled=true where id='day_before'");
    await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')", [e.eventId]);
    assert.equal((await automation.runMemberSmsAutomation()).queued, 0, "invalid Foundations binding cannot fall back to a public reminder");
    await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1", [e.eventId]);
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 0, "confirmed invitation is required");
    // That blocked occurrence is durable; use a newly scheduled occurrence after adding the roster.
    await db.query("update experiences set starts_at=$2 where id=$1", [e.eventId, ago(-1437)]);
    await db.query("insert into experience_registrations(experience_id,person_id,member_id,status,source) values($1,$2,$3,'registered','ops')", [e.eventId,m.personId,m.memberId]);
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 1);
    assert.match(sends.at(-1).body, /Foundations 01 is tomorrow at/);
    assert.doesNotMatch(sends.at(-1).body, /starts today/);
  });
  await t.test("new settings never backfill and changes invalidate an already reserved occurrence", async () => {
    await reset(); const m = await member(); await consent(m); await event();
    await db.query("update private.member_sms_templates set effective_at=$1 where id='call_reminder'", [ago(1)]);
    assert.equal((await automation.runMemberSmsAutomation()).queued, 0, "a send window that opened before the edit is skipped");
    for (const change of [
      "update private.member_sms_templates set enabled=false where id='call_reminder'",
      "update private.member_sms_templates set notice_minutes=90 where id='call_reminder'",
      "update private.member_sms_templates set effective_at=now() where id='call_reminder'",
      "update private.member_sms_automation_jobs set expires_at=expires_at+interval '1 minute'",
    ]) {
      await reset(); const recipient = await member(); const c = await consent(recipient); await acceptedConfirmation(recipient,c); await event();
      const { input, options } = await nextReminder();
      const body = load("src/lib/communications/member-sms-model.ts").memberSmsReminderBody(input, "https://members.theruinedproject.com");
      const reserved = await transport.reserveMemberSmsAttempt(sql, input, body, options);
      assert.ok(reserved.attemptId);
      await db.exec(change);
      const result = await transport.dispatchReservedMemberSms(sql, input, reserved, () => assert.fail("Stale occurrence must not send"), options);
      assert.deepEqual(result, { status: "blocked", reason: "source_ineligible" });
    }
    await reset(); const recipient = await member(); const c = await consent(recipient); await acceptedConfirmation(recipient,c); await event({ startsAt: ago(-1438) });
    await db.exec("update private.member_sms_templates set enabled=true where id='day_before'");
    const { input, options } = await nextReminder();
    assert.equal(input.callDetails.reminderStage, "day_before");
    await db.exec("update private.member_sms_templates set enabled=false where id='day_before'");
    assert.equal(await sql.begin(tx => repo.validateMemberSmsAutomationOccurrence(tx,input,config)), false);
    assert.equal(options.guard instanceof Function, true);
  });
  await t.test("only explicit Foundations 01 sends at 150 minutes with approved copy and current Meet link", async () => {
    for (const minutes of [151,148,139,58]) {
      await reset(); const m=await member(); await consent(m); const e=await event({ startsAt:ago(-minutes), title:"First call" });
      await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')",[e.eventId]);
      await db.query("insert into experience_registrations(experience_id,person_id,status,source) values($1,$2,'registered','ops')",[e.eventId,m.personId]);
      const result=await automation.runMemberSmsAutomation();
      assert.equal(result.accepted,minutes===148 ? 1 : 0, `${minutes} minutes`);
      if (minutes===148) {
        const when=new Intl.DateTimeFormat("en-US",{timeZone:e.timeZone,hour:"numeric",minute:"2-digit",timeZoneName:"shortGeneric"}).format(new Date(e.startsAt));
        assert.equal(sends[1].body,`RU/NED Foundations starts today at ${when}. Your Google Meet link: https://meet.google.com/abc-defg-hij. We’ll see you soon. Reply STOP to unsubscribe or HELP for help.`);
        assert.equal((await automation.runMemberSmsAutomation()).processed,0);
        const job=(await db.query("select reminder_key,extract(epoch from starts_at-due_at)/60 as notice from private.member_sms_automation_jobs where reminder_kind='call_reminder'")).rows[0];
        assert.equal(Number(job.notice),150);
        assert.ok(job.reminder_key.endsWith(":60m"),"original occurrence identity survives changed notice timing");
      }
    }
    await reset(); const m=await member(); await consent(m); await event({startsAt:ago(-148),title:"FOUNDATIONS 01"});
    assert.equal((await automation.runMemberSmsAutomation()).processed,0,"title alone never classifies a call");
  });
  await t.test("Foundations 01 timing never grants consent or access and dispatch rechecks classification and exact Meet link", async () => {
    for (const mutation of [
      async (_m,e)=>db.query("update private.member_email_cadence_event_bindings set kind='foundations_02' where experience_id=$1",[e.eventId]),
      async (_m,e)=>db.query(`update integration_entity_links set metadata='{"meetingUri":"https://meet.google.com/xyz-abcd-efg"}' where local_entity_id=$1`,[e.eventId]),
      async (m)=>db.query("insert into member_registration_access values($1,null)",[m.memberId]),
      async (m)=>consent(m,ago(0),{decision:"withdrawn"}),
    ]) {
      await reset(); const m=await member(); const consentId=await consent(m); await acceptedConfirmation(m,consentId);
      const e=await event({startsAt:ago(-148)});
      await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
      await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')",[e.eventId]);
      await db.query("insert into experience_registrations(experience_id,person_id,status,source) values($1,$2,'registered','ops')",[e.eventId,m.personId]);
      const {input,options}=await nextReminder();const reservation=await transport.reserveMemberSmsAttempt(sql,input,"fixture",options);
      assert.ok(reservation.attemptId);await mutation(m,e);
      assert.equal((await transport.dispatchReservedMemberSms(sql,input,reservation,()=>assert.fail("Changed Foundations source must not send"),options)).status,"blocked");
    }
    await reset();const m=await member();const e=await event({startsAt:ago(-148)});
    await db.query("update experiences set visibility='invite_only',registration_mode='internal' where id=$1",[e.eventId]);
    await db.query("insert into private.member_email_cadence_event_bindings(experience_id,kind) values($1,'foundations_01')",[e.eventId]);
    await db.query("insert into experience_registrations(experience_id,person_id,status,source) values($1,$2,'registered','ops')",[e.eventId,m.personId]);
    assert.equal((await automation.runMemberSmsAutomation()).processed,0,"explicit roster never implies SMS consent");
  });
  await t.test("too early, stale, cancelled, draft, offline and wrong-mode calls never generate reminders", async () => {
    await reset(); const m = await member(); await consent(m);
    await event({ startsAt: ago(-65) }); await event({ startsAt: ago(-49) });
    const cancelled = await event(); await db.query("update experiences set status='cancelled',cancelled_at=now() where id=$1", [cancelled.eventId]);
    const draft = await event(); await db.query("update experiences set status='draft' where id=$1", [draft.eventId]);
    const offline = await event(); await db.query("delete from integration_entity_links where local_entity_id=$1", [offline.eventId]);
    const sandbox = await event(); await db.query("update integration_entity_links set livemode=false where local_entity_id=$1", [sandbox.eventId]);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0); assert.equal(sends.length, 0);
  });
  await t.test("profile hold, removed role, suspended status, and paused participation suppress call access", async () => {
    for (const mutation of [
      async m => db.query("insert into member_registration_access values($1,null)", [m.memberId]),
      async m => db.query("update platform_role_grants set revoked_at=now() where auth_user_id=$1", [m.authId]),
      async m => db.query("update member_lifecycle set account_state='suspended' where member_id=$1", [m.memberId]),
      async m => db.query("update member_lifecycle set standing_state='paused' where member_id=$1", [m.memberId]),
    ]) {
      await reset(); const m = await member(); await consent(m); await event(); await mutation(m);
      await automation.runMemberSmsAutomation(); assert.equal(sends.length, 0);
    }
  });
  await t.test("invite-only, public and registration-required calls require registered attendance; cancellation always wins", async () => {
    for (const visibility of ["invite_only", "public", "all_members"]) {
      for (const status of [null, "waitlisted", "cancelled", "external_pending", "registered"]) {
        await reset(); const m = await member(); await consent(m); const e = await event();
        await db.query("update experiences set visibility=$2,registration_mode='internal' where id=$1", [e.eventId, visibility]);
        if (status) await db.query("insert into experience_registrations(experience_id,person_id,status) values($1,$2,$3)", [e.eventId, m.personId, status]);
        const result = await automation.runMemberSmsAutomation(); assert.equal(result.accepted, status === "registered" ? 1 : 0);
      }
    }
    await reset(); const m = await member(); await consent(m); const e = await event();
    await db.query("insert into experience_registrations(experience_id,person_id,status) values($1,$2,'cancelled')", [e.eventId, m.personId]);
    await automation.runMemberSmsAutomation(); assert.equal(sends.length, 0);
  });
  await t.test("Circle and Block calls follow current dated assignments, completed Foundations and active rooms", async () => {
    for (const variant of ["valid", "unassigned", "forming", "future", "ended", "foundations_pending", "block", "wrong_block"]) {
      await reset(); const m = await member(); await consent(m); const e = await event(); const circle = id(serial++), block = id(serial++);
      await db.query("insert into circles values($1,$2,$3,null)", [circle, variant === "forming" ? "forming" : "active", ago(60)]);
      if (variant !== "unassigned") await db.query(`insert into circle_member_assignments(member_id,circle_id,ended_at,assigned_at)
        values($1,$2,$3,$4)`, [m.memberId, circle, variant === "ended" ? ago(1) : null, variant === "future" ? ago(-60) : ago(60)]);
      await db.query("update experiences set visibility='circle',circle_id=$2 where id=$1", [e.eventId, circle]);
      if (variant === "foundations_pending") await db.query("update member_lifecycle set foundations_state='in_progress' where member_id=$1", [m.memberId]);
      if (["block", "wrong_block"].includes(variant)) {
        await db.query("insert into membership_blocks values($1,'active',$2,null)", [block, ago(60)]);
        await db.query("insert into block_circle_assignments(circle_id,block_id,assigned_at) values($1,$2,$3)", [circle, block, ago(60)]);
        await db.query("update experiences set visibility='block',circle_id=null,block_id=$2 where id=$1", [e.eventId, variant === "wrong_block" ? id(serial++) : block]);
      }
      assert.equal((await automation.runMemberSmsAutomation()).accepted, ["valid", "block"].includes(variant) ? 1 : 0, variant);
    }
  });
  await t.test("final dispatch rejects cancellation, changed start, audience removal, link removal, stale window and new withdrawal", async () => {
    for (const mutation of [
      async (m,e) => db.query("update experiences set status='cancelled',cancelled_at=now() where id=$1", [e.eventId]),
      async (m,e) => db.query("update experiences set starts_at=starts_at+interval '1 day' where id=$1", [e.eventId]),
      async (m,e) => db.query("update experiences set visibility='invite_only' where id=$1", [e.eventId]),
      async (m,e) => db.query("delete from integration_entity_links where local_entity_id=$1", [e.eventId]),
      async () => db.exec("update private.member_sms_automation_jobs set expires_at=now()-interval '1 second'"),
      async m => consent(m, ago(0), { decision: "withdrawn" }),
    ]) {
      await reset(); const m = await member(); const consentId = await consent(m); await acceptedConfirmation(m, consentId); const e = await event();
      const { input, options } = await nextReminder();
      const reservation = await transport.reserveMemberSmsAttempt(sql, input, "fixture", options);
      assert.ok(reservation.attemptId); await mutation(m,e);
      const result = await transport.dispatchReservedMemberSms(sql, input, reservation, () => assert.fail("Changed source must not send"), options);
      assert.equal(result.status, "blocked");
    }
  });
  await t.test("rescheduling creates only a fresh future occurrence and an unknown result is never retried", async () => {
    await reset(); const m = await member(); const consentId = await consent(m); await acceptedConfirmation(m, consentId); const e = await event(); providerFails = true;
    assert.equal((await automation.runMemberSmsAutomation()).unknown, 1);
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0); assert.equal(sends.length, 1);
    providerFails = false;
    await db.query("update experiences set starts_at=$2 where id=$1", [e.eventId, ago(-57)]);
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 1); assert.equal(sends.length, 2);
  });
  await t.test("a failed or uncertain enrollment confirmation blocks the call and never triggers an automatic resend", async () => {
    await reset(); const m = await member(); await consent(m, ago(90)); const e = await event(); providerFails = true;
    const result = await automation.runMemberSmsAutomation();
    assert.equal(result.unknown, 1); assert.equal(result.accepted, 0); assert.equal(sends.length, 1);
    assert.match(sends[0].body, /You opted in/);
    providerFails = false;
    await db.query("update experiences set starts_at=$2 where id=$1", [e.eventId, ago(-57)]);
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 0); assert.equal(sends.length, 1);
    await reset(); const another = await member(); const consentId = await consent(another); await acceptedConfirmation(another, consentId);
    await db.exec("update private.member_sms_delivery_attempts set delivery_status='undelivered'"); await event();
    assert.equal((await automation.runMemberSmsAutomation()).accepted, 0); assert.equal(sends.length, 0);
  });
  await t.test("claimed worker crashes are not reclaimed; blocked jobs do not starve eligible later jobs", async () => {
    await reset(); const m = await member(); await consent(m); await event();
    const { job } = await nextReminder();
    assert.equal((await automation.runMemberSmsAutomation()).processed, 0);
    assert.equal((await db.query("select status from private.member_sms_automation_jobs where id=$1", [job.id])).rows[0].status, "processing");
    await reset(); const valid = await member(); await consent(valid); await event();
    await db.query(`insert into private.member_sms_automation_jobs(member_id,reminder_kind,reminder_key,due_at,expires_at)
      select $1,'opt_in_confirmation','invalid:'||n::text,now()-interval '5 minutes',now()+interval '5 minutes'
      from generate_series(1,105) n`, [valid.memberId]);
    const first = await automation.runMemberSmsAutomation(); assert.equal(first.processed, 100); assert.equal(first.blocked, 100);
    const second = await automation.runMemberSmsAutomation(); assert.equal(second.processed, 6); assert.equal(second.accepted, 1);
    assert.equal(sends.length, 2);
  });
});
