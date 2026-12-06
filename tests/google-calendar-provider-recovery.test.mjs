import assert from "node:assert/strict";
import * as buffer from "node:buffer";
import * as crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const organizer = "calendar@example.test";
const draft = {
  attendees: [{ email: "current-member@example.test" }],
  description: "Current details.",
  end: { dateTime: "2026-09-12T21:00:00-06:00", timeZone: "America/Denver" },
  location: "Current venue",
  requestKey: "experience:11111111-1111-4111-8111-111111111111:create:v1",
  sourceUrl: "https://members.example.test/my/experiences/example",
  start: { dateTime: "2026-09-12T18:00:00-06:00", timeZone: "America/Denver" },
  summary: "Current Circle gathering",
};

async function compile(path, dependencies, context = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const cjsModule = { exports: {} };
  // The actual provider client runs with isolated configuration and auth cache.
  // Neither real credentials nor a network-capable auth implementation is used.
  new Function("require", "module", "exports", "process", "globalThis", compiled)((name) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, cjsModule, cjsModule.exports, { env: context.env ?? {} }, {});
  return cjsModule.exports;
}

const model = await compile("src/lib/google/calendar-model.ts", { "node:crypto": crypto });

async function clientFixture(respond) {
  const calls = [];
  class MockOAuthClient {
    setCredentials() {}
    async request(options) {
      calls.push(structuredClone(options));
      return { data: structuredClone(await respond(options, calls.length)) };
    }
  }
  class UnexpectedServiceAccount {
    constructor() { throw new Error("Service-account authentication is outside this isolated fixture."); }
  }
  const client = await compile("src/lib/google/calendar.ts", {
    "server-only": {},
    "node:buffer": buffer,
    "node:crypto": crypto,
    "google-auth-library": { OAuth2Client: MockOAuthClient, JWT: UnexpectedServiceAccount },
    "@/lib/google/calendar-model": model,
  }, {
    env: {
      GOOGLE_CALENDAR_ENABLED: "true",
      GOOGLE_CALENDAR_ORGANIZER_EMAIL: organizer,
      GOOGLE_CALENDAR_CALENDAR_ID: "primary",
      GOOGLE_CALENDAR_OAUTH_CLIENT_ID: "isolated-client",
      GOOGLE_CALENDAR_OAUTH_CLIENT_SECRET: "isolated-secret",
      GOOGLE_CALENDAR_OAUTH_REFRESH_TOKEN: "isolated-refresh",
    },
  });
  return { client, calls };
}

function remoteEvent(input = draft, overrides = {}) {
  const body = model.buildGoogleCalendarCreateBody(input, organizer);
  return {
    ...body,
    etag: '"remote-v1"',
    organizer: { email: organizer },
    status: "confirmed",
    conferenceData: {
      conferenceId: "abc-defg-hij",
      createRequest: { requestId: body.conferenceData.createRequest.requestId, status: { statusCode: "success" } },
      entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/abc-defg-hij" }],
    },
    ...overrides,
  };
}

function providerError(status) {
  return Object.assign(new Error("Simulated provider response"), { response: { status } });
}

function assertReadOnly(calls) {
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => call.method === "GET"));
}

test("recovering an unchanged create reads the existing event without another invitation write", async () => {
  const remote = remoteEvent();
  const { client, calls } = await clientFixture(() => remote);
  const result = await client.createGoogleCalendarEvent({ ...draft, recoverExisting: true });
  assert.deepEqual(calls.map((call) => call.method), ["GET"]);
  assert.ok(calls[0].url.endsWith(`/events/${remote.id}`));
  assert.equal(result.eventId, remote.id);
  assert.equal(result.meetReady, true);
  assert.equal(result.organizerVerified, true);
});

test("a supplied Meet link is sent once without creating or polling for another conference", async () => {
  const meetingUrl = "https://meet.google.com/xyz-abcd-efg";
  const { client, calls } = await clientFixture((options) => ({
    ...options.data, etag: '"supplied-link"', organizer: { email: organizer }, status: "confirmed",
  }));
  const result = await client.createGoogleCalendarEvent({ ...draft, meetingUrl });
  assert.deepEqual(calls.map((call) => call.method), ["POST"]);
  assert.equal(calls[0].data.conferenceData, null);
  assert.equal(calls[0].data.location, meetingUrl);
  assert.ok(calls[0].data.description.includes(meetingUrl));
  assert.equal(calls[0].params.sendUpdates, "all");
  assert.equal(result.meetUrl, meetingUrl);
  assert.equal(result.meetReady, true);
});

test("supplied-link recovery replaces an old generated Meet and reconciles an ambiguous update", async () => {
  const meetingUrl = "https://meet.google.com/xyz-abcd-efg";
  let remote = remoteEvent(draft, { hangoutLink: "https://meet.google.com/abc-defg-hij" });
  const { client, calls } = await clientFixture((options) => {
    if (options.method === "PATCH") {
      assert.equal(options.data.conferenceData, null);
      remote = { ...remote, ...options.data, etag: '"explicit-meet"' };
      delete remote.hangoutLink;
      throw providerError(503);
    }
    assert.equal(options.method, "GET");
    return remote;
  });
  const result = await client.createGoogleCalendarEvent({ ...draft, meetingUrl, recoverExisting: true });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "PATCH", "GET"]);
  assert.equal(result.meetUrl, meetingUrl);
  assert.equal(result.meetReady, true);
  const callCount = calls.length;
  await client.createGoogleCalendarEvent({ ...draft, meetingUrl, recoverExisting: true });
  assert.deepEqual(calls.slice(callCount).map((call) => call.method), ["GET"]);
});

test("recovery updates stale text and attendees using the latest provider ETag, never another create", async () => {
  let remote = remoteEvent({ ...draft, summary: "Obsolete title", attendees: [{ email: "removed-member@example.test" }] });
  const { client, calls } = await clientFixture((options, count) => {
    if (options.method === "GET") {
      if (count === 2) remote = { ...remote, etag: '"freshly-read-v2"' };
      return remote;
    }
    assert.equal(options.method, "PATCH");
    assert.equal(options.headers["If-Match"], '"freshly-read-v2"');
    remote = { ...remote, ...options.data, etag: '"applied-v3"' };
    return remote;
  });
  const result = await client.createGoogleCalendarEvent({ ...draft, recoverExisting: true });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "PATCH"]);
  assert.equal(calls[2].params.sendUpdates, "all");
  assert.equal(remote.summary, draft.summary);
  assert.deepEqual(remote.attendees, draft.attendees);
  assert.equal(result.etag, '"applied-v3"');
  assert.ok(model.googleCalendarEventMatchesBody(remote, model.buildGoogleCalendarCreateBody(draft, organizer)));
});

test("audience updates preserve retained Google RSVPs and never respond for a new guest", async () => {
  const existing = [
    { email: "ACCEPTED@example.test", responseStatus: "accepted" },
    { email: "declined@example.test", responseStatus: "declined" },
    { email: "tentative@example.test", responseStatus: "tentative" },
    { email: "waiting@example.test", responseStatus: "needsAction" },
    { email: "removed@example.test", responseStatus: "accepted" },
  ];
  const next = { ...draft, attendees: [
    ...existing.slice(0, 4).map(({ email }) => ({ email: email.toLowerCase() })),
    { email: "new@example.test", responseStatus: "accepted" }, // Untrusted desired input must not autoaccept.
  ] };
  let remote = remoteEvent(draft, { attendees: existing });
  const { client, calls } = await clientFixture(options => {
    if (options.method === "PATCH") remote = { ...remote, ...options.data, etag: '"updated"' };
    return remote;
  });
  await client.updateGoogleCalendarEvent({ ...next, eventId: remote.id, requestKey: `${draft.requestKey}:audience:v2` });
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH"]);
  assert.deepEqual(calls[1].data.attendees, [
    { email: "accepted@example.test", responseStatus: "accepted" },
    { email: "declined@example.test", responseStatus: "declined" },
    { email: "new@example.test" },
    { email: "tentative@example.test", responseStatus: "tentative" },
    { email: "waiting@example.test", responseStatus: "needsAction" },
  ]);
  assert.ok(model.buildGoogleCalendarCreateBody(next, organizer).attendees.every(attendee => !Object.hasOwn(attendee, "responseStatus")), "Creating a guest never sets their response");
});

test("optimistic update retries reread and preserve a newly changed RSVP", async () => {
  let remote = remoteEvent(draft, { attendees: [{ email: draft.attendees[0].email, responseStatus: "accepted" }] });
  let patches = 0;
  const { client, calls } = await clientFixture(options => {
    if (options.method === "GET") return remote;
    assert.equal(options.method, "PATCH");
    patches += 1;
    if (patches === 1) {
      assert.equal(options.data.attendees[0].responseStatus, "accepted");
      remote = { ...remote, etag: '"rsvp-changed"', attendees: [{ email: draft.attendees[0].email, responseStatus: "declined" }] };
      throw providerError(412);
    }
    assert.equal(options.headers["If-Match"], '"rsvp-changed"');
    assert.equal(options.data.attendees[0].responseStatus, "declined");
    remote = { ...remote, ...options.data, etag: '"updated-after-rsvp"' };
    return remote;
  });
  await client.updateGoogleCalendarEvent({ ...draft, summary: "Updated call", eventId: remote.id, requestKey: `${draft.requestKey}:edit:v3` });
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH", "GET", "PATCH"]);
  assert.equal(remote.attendees[0].responseStatus, "declined");
});

test("a rolling-window check sends no update for an unchanged guest list and event", async () => {
  const remote = remoteEvent(draft, { attendees: [{ email: draft.attendees[0].email, responseStatus: "accepted" }] });
  const { client, calls } = await clientFixture(() => remote);
  const result = await client.updateGoogleCalendarEvent({ ...draft, eventId: remote.id, requestKey: "new-window-check" });
  assertReadOnly(calls);
  assert.equal(result.eventId, remote.id);
});

test("a future Circle rename patches just the copy and private marker without an invitation", async () => {
  const remoteGuest = { email: draft.attendees[0].email, responseStatus: "declined", comment: "Previously declined" };
  let remote = remoteEvent(draft, { attendees: [remoteGuest] });
  const { client, calls } = await clientFixture(options => {
    if (options.method === "PATCH") {
      assert.deepEqual(Object.keys(options.data).sort(), ["description", "extendedProperties", "summary"]);
      assert.equal(options.params.sendUpdates, "none");
      assert.equal(options.headers["If-Match"], remote.etag);
      remote = { ...remote, ...options.data, etag: '"renamed"' };
    }
    return remote;
  });
  const attempts = [];
  const input = { ...draft, eventId: remote.id, summary: "Ash — WHY", description: "Ash Circle",
    invitationOpensAt: new Date(Date.now() + 86_400_000).toISOString(), onWriteAttempt: attempt => attempts.push(attempt) };
  assert.equal((await client.updateGoogleCalendarEvent(input)).etag, '"renamed"');
  await client.updateGoogleCalendarEvent({ ...input, requestKey: "next-audience-revision" });
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH", "GET"]);
  assert.deepEqual(attempts, [{ method: "PATCH", sendUpdates: "none" }]);
  assert.deepEqual(remote.attendees, [remoteGuest]);
});

test("near-term copy and changes to guests, timing, location, source, Meet or permissions still notify all", async () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  for (const [change, patch, remoteChanges] of [
    ["near-term copy", { invitationOpensAt: new Date(Date.now() - 1).toISOString() }],
    ["guest addition", { attendees: [...draft.attendees, { email: "new@example.test" }] }],
    ["guest removal", { attendees: [] }],
    ["time change", { end: { ...draft.end, dateTime: "2026-09-12T22:00:00-06:00" } }],
    ["time zone", { start: { ...draft.start, timeZone: "America/Phoenix" } }],
    ["location", { location: "New venue" }],
    ["source", { sourceUrl: "https://members.example.test/new-place" }],
    ["Meet", { meetingUrl: "https://meet.google.com/bcd-efgh-ijk" }],
    ["guest permissions", {}, { guestsCanModify: true }],
    ["unverified window", { invitationOpensAt: null }],
  ]) {
    let remote = remoteEvent(draft, { attendees: [{ ...draft.attendees[0], responseStatus: "accepted" }], ...remoteChanges });
    const { client, calls } = await clientFixture(options => {
      if (options.method === "PATCH") remote = { ...remote, ...options.data };
      return remote;
    });
    const attempts = [];
    await client.updateGoogleCalendarEvent({ ...draft, eventId: remote.id, summary: "New Circle title",
      invitationOpensAt: future, ...patch, onWriteAttempt: attempt => attempts.push(attempt) });
    assert.deepEqual(calls.map(c => c.method), ["GET", "PATCH"], change);
    assert.equal(calls[1].params.sendUpdates, "all", change);
    assert.deepEqual(attempts, [{ method: "PATCH", sendUpdates: "all" }], change);
  }
});

test("a race changing the venue converts a silent copy retry into a material update", async () => {
  let remote = remoteEvent();
  const attempts = [];
  const { client, calls } = await clientFixture(options => {
    if (options.method !== "PATCH") return remote;
    if (attempts.length === 1) {
      remote = { ...remote, location: "Changed by organizer", etag: '"changed"' };
      throw providerError(412);
    }
    assert.equal(options.headers["If-Match"], '"changed"');
    remote = { ...remote, ...options.data };
    return remote;
  });
  await client.updateGoogleCalendarEvent({ ...draft, summary: "New title", eventId: remote.id,
    invitationOpensAt: new Date(Date.now() + 86_400_000).toISOString(), onWriteAttempt: attempt => attempts.push(attempt) });
  assert.deepEqual(calls.map(c => c.method), ["GET", "PATCH", "GET", "PATCH"]);
  assert.deepEqual(attempts.map(a => a.sendUpdates), ["none", "all"]);
});

test("a changed Google guest list is re-evaluated before any calendar write", async () => {
  const remote = remoteEvent(draft, { attendees: [{ email: "changed@example.test" }] });
  const { client, calls } = await clientFixture(() => remote);
  await assert.rejects(client.updateGoogleCalendarEvent({ ...draft, eventId: remote.id, observedGuestEmails: [] }),
    (error) => error.name === "GoogleCalendarConflictError");
  assertReadOnly(calls);
});

test("a member losing eligibility during the provider read cannot receive a new invite", async () => {
  const remote = remoteEvent(draft, { attendees: [] });
  const { client, calls } = await clientFixture(() => remote);
  await assert.rejects(client.updateGoogleCalendarEvent({ ...draft, eventId: remote.id, observedGuestEmails: [],
    beforeGuestWrite: async () => { throw new Error("no longer eligible"); } }), /no longer eligible/);
  assertReadOnly(calls);
});

test("RSVP changes alone never trigger an invitation rewrite", async () => {
  const remote = remoteEvent(draft, { attendees: [{ email: draft.attendees[0].email, responseStatus: "declined" }] });
  const { client, calls } = await clientFixture(() => remote);
  await client.createGoogleCalendarEvent({ ...draft, recoverExisting: true });
  assertReadOnly(calls);
  assert.equal(model.googleCalendarEventMatchesBody(remote, model.buildGoogleCalendarCreateBody(draft, organizer)), true);
});

test("an ambiguous create response reconciles an existing stale event before returning success", async () => {
  let remote = remoteEvent({ ...draft, description: "Earlier details", attendees: [{ email: "previous-member@example.test" }] });
  const { client, calls } = await clientFixture((options) => {
    if (options.method === "POST") throw providerError(409);
    if (options.method === "PATCH") remote = { ...remote, ...options.data, etag: '"reconciled"' };
    return remote;
  });
  const result = await client.createGoogleCalendarEvent(draft);
  assert.deepEqual(calls.map((call) => call.method), ["POST", "GET", "GET", "PATCH"]);
  assert.deepEqual(remote.attendees, draft.attendees);
  assert.equal(remote.description, draft.description);
  assert.equal(result.etag, '"reconciled"');
});

test("GET-first recovery creates only after an explicit missing-event response", async () => {
  const { client, calls } = await clientFixture((options) => {
    if (options.method === "GET") throw providerError(404);
    assert.equal(options.method, "POST");
    return remoteEvent();
  });
  await client.createGoogleCalendarEvent({ ...draft, recoverExisting: true });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "POST"]);
  assert.equal(calls[1].data.id, model.googleCalendarEventIdForRequestKey(draft.requestKey));
  assert.equal(calls[1].params.sendUpdates, "all");
  assert.equal(calls[1].params.conferenceDataVersion, 1);
});

test("failed provider reads never become permission-bypassing or duplicate creates", async () => {
  for (const status of [401, 403, 410, 429, 500]) {
    const { client, calls } = await clientFixture(() => { throw providerError(status); });
    await assert.rejects(client.createGoogleCalendarEvent({ ...draft, recoverExisting: true }),
      (error) => error instanceof client.GoogleCalendarApiError && error.status === status);
    assert.deepEqual(calls.map((call) => call.method), ["GET"]);
  }
});

test("recovery refuses unrelated or differently owned events before attempting a write", async () => {
  const variants = [
    { organizer: { email: "different-owner@example.test" } },
    { extendedProperties: { private: {} } },
    { extendedProperties: { private: { ruinedCreateRequest: "f".repeat(64) } } },
    { id: model.googleCalendarEventIdForRequestKey(`${draft.requestKey}:different`) },
  ];
  for (const overrides of variants) {
    const { client, calls } = await clientFixture(() => remoteEvent(draft, overrides));
    await assert.rejects(client.createGoogleCalendarEvent({ ...draft, recoverExisting: true }), client.GoogleCalendarConflictError);
    assertReadOnly(calls);
  }
});

test("explicit binding verification is read-only and requires Ruined ownership and organizer", async () => {
  const remote = remoteEvent();
  const { client, calls } = await clientFixture(() => remote);
  const result = await client.getRuinedOwnedGoogleCalendarEventResult(remote.id);
  assert.equal(result.eventId, remote.id);
  assert.equal(result.organizerVerified, true);
  assertReadOnly(calls);
  for (const overrides of [{ organizer: { email: "other@example.test" } }, { extendedProperties: { private: {} } }]) {
    const fixture = await clientFixture(() => remoteEvent(draft, overrides));
    await assert.rejects(fixture.client.getRuinedOwnedGoogleCalendarEventResult(remote.id), fixture.client.GoogleCalendarConflictError);
    assertReadOnly(fixture.calls);
  }
});

test("repeated cancellation treats both deleted-event responses as success, but preserves authorization failures", async () => {
  const id = model.googleCalendarEventIdForRequestKey(draft.requestKey);
  for (const status of [404, 410, 403, 500]) {
    const { client, calls } = await clientFixture(() => { throw providerError(status); });
    if (status === 404 || status === 410) await client.cancelGoogleCalendarEvent(id);
    else await assert.rejects(client.cancelGoogleCalendarEvent(id),
      (error) => error instanceof client.GoogleCalendarApiError && error.status === status);
    assert.deepEqual(calls.map((call) => call.method), ["DELETE"]);
    assert.equal(calls[0].params.sendUpdates, "all");
    assert.ok(calls[0].url.endsWith(`/events/${id}`));
  }
});
