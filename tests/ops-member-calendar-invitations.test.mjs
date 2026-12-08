import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { NextResponse } from "next/server.js";
import ts from "typescript";

async function load(path, dependencies) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`);
    return dependencies[name];
  }, mod, mod.exports);
  return mod.exports;
}
class OpsRepositoryError extends Error { constructor(code, message) { super(message); this.code = code; } }

test("member Calendar history is scoped, bounded, read-only and distinguishes requests from Google acknowledgement", async t => {
  const pg = new PGlite(); t.after(() => pg.close());
  await pg.exec(`
    create table ruined_members(id uuid primary key, deleted_at timestamptz);
    create table experiences(id uuid primary key,title text,starts_at timestamptz,timezone text);
    create table experience_calendar_links(experience_id uuid,provider text,status text,provider_html_url text);
    create table experience_registrations(experience_id uuid,member_id uuid,status text);
    create table experience_calendar_attendee_events(id bigint generated always as identity,experience_id uuid,member_id uuid,
      attendee_email text,occurred_at timestamptz,action text,outcome text,provider_response_status text);
  `);
  const member = randomUUID(), other = randomUUID(), actor = randomUUID();
  const event = randomUUID(), scheduled = randomUUID(), old = randomUUID(), unrelated = randomUUID();
  await pg.query("insert into ruined_members(id) values($1),($2)", [member, other]);
  for (const [id, title, days] of [[event, "Next Circle call", 1], [scheduled, "Next month", 20], [old, "Outside window", -100], [unrelated, "Other member only", 2]]) {
    await pg.query("insert into experiences values($1,$2,now()+$3::integer*interval '1 day','America/Denver')", [id, title, days]);
  }
  await pg.query("insert into experience_calendar_links values($1,'google','pending_update','https://calendar.google.com/calendar/event?eid=approved'),($2,'google','active','javascript:alert(1)')", [event, scheduled]);
  await pg.query("insert into experience_registrations values($1,$2,'registered'),($3,$4,'registered')", [scheduled, member, unrelated, other]);
  await pg.query(`insert into experience_calendar_attendee_events(experience_id,member_id,attendee_email,occurred_at,action,outcome,provider_response_status) values
    ($1,$2,'member@example.com',now()-interval '1 hour','add','applied','needs_action'),
    ($1,$2,'member@example.com',now(),'update','requested',null),
    ($1,$3,'private-other@example.com',now()+interval '1 minute','remove','failed',null),
    ($4,$2,'member@example.com',now(),'add','applied','accepted')`, [event, member, other, old]);
  let accessChecks = 0, dataReads = 0;
  function bridge(client) {
    const sql = async (strings, ...values) => {
      dataReads++;
      return (await client.query(strings.reduce((text, part, i) => text + (i ? `$${i}` : "") + part, ""), values)).rows;
    };
    sql.begin = callback => client.transaction(tx => callback(bridge(tx)));
    return sql;
  }
  const sql = bridge(pg);
  const { getOpsMemberCalendarInvitations: get } = await load("src/lib/platform/ops-member-calendar-invitations.ts", {
    "server-only": {}, "@/lib/database/server": { getApplicationDatabase: () => sql },
    "@/lib/platform/ops-repository": { OpsRepositoryError, requireOpsAdmin: async (_tx, id) => {
      accessChecks++;
      if (id !== actor) throw new OpsRepositoryError("forbidden", "Administrator required.");
    } },
  });
  await assert.rejects(get(other, member), error => error.code === "forbidden");
  assert.equal(dataReads, 0, "authorization precedes any member or invitation read");
  await assert.rejects(get(actor, "bad-id"), error => error.code === "invalid_request");
  assert.equal(accessChecks, 1);
  const before = (await pg.query("select * from experience_calendar_attendee_events order by id")).rows;
  const report = await get(actor, member);
  assert.deepEqual(report.invitations.map(row => row.experienceId), [event, scheduled]);
  assert.equal(report.invitations[0].outcome, "requested", "a new request is not called accepted because an older request succeeded");
  assert.equal(report.invitations[0].recipientEmail, "member@example.com");
  assert.equal(report.invitations[0].responseStatus, null);
  assert.equal(report.invitations[0].calendarStatus, "pending_update");
  assert.equal(report.invitations[1].outcome, null, "registration is not Google acceptance");
  assert.equal(report.invitations[1].googleEventUrl, null, "unsafe provider links are not returned");
  assert.equal(Date.parse(report.invitations[1].startsAt) - Date.parse(report.invitations[1].invitationOpensAt), 7 * 86400000);
  assert.doesNotMatch(JSON.stringify(report), /private-other/);
  assert.deepEqual((await pg.query("select * from experience_calendar_attendee_events order by id")).rows, before);
  await pg.query("update ruined_members set deleted_at=now() where id=$1", [member]);
  await assert.rejects(get(actor, member), error => error.code === "not_found");
});

test("Calendar history endpoint requires login and keeps outcomes private", async () => {
  let viewer = null, error = null, calls = 0;
  const member = randomUUID();
  const route = await load("app/api/ops/members/[memberId]/calendar-invitations/route.ts", {
    "next/server": { NextResponse }, "@/lib/auth/session": { getCurrentPlatformViewer: async () => viewer },
    "@/lib/platform/ops-repository": { OpsRepositoryError },
    "@/lib/platform/ops-member-calendar-invitations": { getOpsMemberCalendarInvitations: async (_actor, id) => {
      calls++; assert.equal(id, member); if (error) throw error; return { checkedAt: new Date().toISOString(), invitations: [] };
    } },
  });
  const get = () => route.GET(new Request("https://members.example.com/api/ops/members/member/calendar-invitations"), { params: Promise.resolve({ memberId: member }) });
  assert.equal((await get()).status, 401); assert.equal(calls, 0);
  viewer = { authUserId: randomUUID() }; error = new OpsRepositoryError("forbidden", "Administrator required.");
  assert.equal((await get()).status, 403);
  error = null; const response = await get(); assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Cookie");
  assert.deepEqual((await response.json()).invitations, []);
});
