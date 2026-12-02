import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { loader, sqlFor } from "./helpers/member-sms-fixture.mjs";

const { paceCalendarInvitationAdditions } = loader()("src/lib/platform/calendar-invitation-pacing.ts");
const hour = 3_600_000;

test("calendar invitation pacing uses applied additions and outstanding provider reservations", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create table experiences(id uuid primary key, starts_at timestamptz, status text);
    create table experience_calendar_links(id uuid primary key, experience_id uuid, livemode boolean,
      current_sync_request_id uuid, status text, meet_url text, next_invitation_at timestamptz, next_reconcile_at timestamptz);
    create table experience_calendar_sync_requests(id uuid primary key, calendar_link_id uuid, experience_id uuid,
      event_snapshot jsonb, action text, status text, last_attempt_at timestamptz, created_at timestamptz, completed_at timestamptz);
    create table experience_calendar_attendee_events(calendar_link_id uuid, experience_id uuid, person_id uuid,
      action text, outcome text, occurred_at timestamptz);
  `);
  const now = Date.now();
  const person = randomUUID(), other = randomUUID(), early = randomUUID(), later = randomUUID(), link = randomUUID();
  const call = { experienceId: later, startsAt: new Date(now + 48 * hour), livemode: true,
    candidates: [{ personId: person }, { personId: other }], eligiblePersonIdsForEvent: async () => new Set([person]) };
  const check = (overrides = {}) => db.transaction(tx => paceCalendarInvitationAdditions(sqlFor(tx), { ...call, ...overrides }));
  await db.query("insert into experiences values ($1,$2,'published')", [early, new Date(now + 24 * hour)]);
  await db.query("insert into experience_calendar_links values ($1,$2,true,null,'active','meet',null,null)", [link, early]);
  assert.deepEqual((await check()).readyPersonIds, new Set([person, other]));

  await db.exec("update experience_calendar_links set next_invitation_at = now() - interval '1 minute'");
  const prioritized = await check();
  assert.deepEqual(prioritized.readyPersonIds, new Set([other]), "the soonest eligible call gets the first guest addition");
  assert.ok(prioritized.nextCheckAt.getTime() > now);

  const request = randomUUID(), guest = { personId: person, email: "member@example.test" };
  await db.query("insert into experience_calendar_sync_requests values ($1,$2,$3,$4,'update','processing',now(),now(),null)",
    [request, link, early, JSON.stringify({ attendees: [guest] })]);
  await db.query("update experience_calendar_links set current_sync_request_id=$1, next_invitation_at=null", [request]);
  const reserved = await check();
  assert.deepEqual(reserved.readyPersonIds, new Set([other]), "a reserved addition prevents a concurrent send for another event");
  assert.ok(reserved.nextCheckAt.getTime() >= now + hour - 5000);
  assert.equal((await check({ experienceId: early })).readyPersonIds.size, 2, "retry can finish its own reservation");
  assert.equal((await check({ livemode: false })).readyPersonIds.size, 2, "separate provider mode");

  await db.query("insert into experience_calendar_sync_requests values ($1,$2,$3,$4,'create','succeeded',null,now(),now())",
    [randomUUID(), link, early, JSON.stringify({ attendees: [guest] })]);
  assert.equal((await check()).readyPersonIds.size, 2, "retained guest on an unrelated update did not receive a first invitation");
  await db.query("insert into experience_calendar_attendee_events values ($1,$2,$3,'add','applied',now() - interval '10 minutes')",
    [link, early, person]);
  const applied = await check();
  assert.deepEqual(applied.readyPersonIds, new Set([other]));
  assert.ok(Math.abs(applied.nextCheckAt.getTime() - now - 50 * 60_000) < 10_000);
  const imminent = await check({ startsAt: new Date(now + 5 * 60_000) });
  assert.deepEqual(imminent.readyPersonIds, new Set([person, other]), "near-start invitations clear the spacing limit");
  assert.equal(imminent.nextCheckAt, null);
  assert.equal((await check({ startsAt: new Date(now - hour) })).readyPersonIds.size, 0);
});
