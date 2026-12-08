import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

class OpsRepositoryError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}
function harness() {
  const state = { trusted: true, viewer: { authUserId: "authenticated-admin" }, forbidden: false };
  const calls = [];
  const repository = { OpsRepositoryError };
  for (const name of ["assignMemberToCircle", "assignCircleMembers", "addCircleAffiliation", "endMemberCircleAssignment", "transferMemberToCircle"]) {
    repository[name] = async input => {
      if (state.forbidden) throw new OpsRepositoryError("forbidden", "Administrator access is required.");
      calls.push({ name, input });
      return name === "assignCircleMembers" ? input.memberIds.map(memberId => ({ created: true, memberId })) : { created: true };
    };
  }
  function load(path) {
    const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const output = { exports: {} };
    new Function("require", "module", "exports", code)(name => {
      if (name === "next/server") return { NextResponse: { json: Response.json } };
      if (name === "@/lib/auth/request") return { isTrustedPlatformOrigin: () => state.trusted };
      if (name === "@/lib/auth/session") return { getCurrentPlatformViewer: async () => state.viewer };
      if (name === "@/lib/platform/ops-repository") return repository;
      throw new Error(`Unexpected dependency or provider work: ${name}`);
    }, output, output.exports);
    return output.exports;
  }
  const assignments = load("app/api/ops/circle-assignments/route.ts");
  const transfers = load("app/api/ops/circle-transfers/route.ts");
  function run(body, { method = "POST", transfer = false, contentType = "application/json" } = {}) {
    return (transfer ? transfers : assignments)[method](new Request("https://members.example.test/api/ops/circle-assignments", {
      method, headers: { "Content-Type": contentType }, body: JSON.stringify(body),
    }));
  }
  return { state, calls, run };
}
const memberId = "11111111-1111-4111-8111-111111111111";
const circleId = "22222222-2222-4222-8222-222222222222";

test("all placement modes require origin, session, JSON and repository administrator authorization", async () => {
  for (const [body, options] of [
    [{ memberId, circleId }, {}],
    [{ memberIds: [memberId], circleId }, {}],
    [{ memberId, circleId, kind: "affiliation" }, {}],
    [{ memberId, circleId, assignmentId: "12", lastSeatChoice: "vacant" }, { method: "PATCH" }],
    [{ memberId, fromCircleId: circleId, toCircleId: "destination", assignmentId: "12", lastSeatChoice: "archive" }, { transfer: true }],
  ]) {
    const fixture = harness();
    fixture.state.trusted = false;
    assert.equal((await fixture.run(body, options)).status, 403);
    fixture.state.trusted = true; fixture.state.viewer = null;
    assert.equal((await fixture.run(body, options)).status, 401);
    fixture.state.viewer = { authUserId: "authenticated-member" };
    assert.equal((await fixture.run(body, { ...options, contentType: "text/plain" })).status, 415);
    fixture.state.forbidden = true;
    const response = await fixture.run(body, options);
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(fixture.calls.length, 0);
  }
});

test("bulk and additional seats dispatch separately with a session-derived actor and no inline provider work", async () => {
  const fixture = harness();
  assert.equal((await fixture.run({ memberIds: [memberId], circleId, actorAuthUserId: "forged", exceptionReason: "Keep the group together" })).status, 201);
  assert.deepEqual(fixture.calls[0], { name: "assignCircleMembers", input: {
    actorAuthUserId: "authenticated-admin", circleId, memberIds: [memberId], exceptionReason: "Keep the group together",
  } });
  assert.equal((await fixture.run({ memberId, circleId, kind: "affiliation", actorAuthUserId: "forged" })).status, 201);
  assert.deepEqual(fixture.calls[1], { name: "addCircleAffiliation", input: {
    actorAuthUserId: "authenticated-admin", circleId, memberId, exceptionReason: undefined,
  } });
  assert.equal((await fixture.run({ memberId, circleId })).status, 201);
  assert.equal(fixture.calls[2].name, "assignMemberToCircle");
});

test("ambiguous or malformed batch modes fail before any placement is attempted", async () => {
  const fixture = harness();
  for (const body of [null, [], "member", { circleId, memberIds: [] }, { circleId, memberIds: [1] },
    { circleId, memberIds: Array(101).fill(memberId) }, { circleId, memberIds: [memberId], memberId },
    { circleId, memberIds: [memberId], kind: "affiliation" }, { circleId, memberIds: [memberId], reviewId: "review" },
    { circleId, memberId, kind: "primary" }, { circleId, memberId, kind: "affiliation", reviewId: "review" },
  ]) assert.equal((await fixture.run(body)).status, 400, JSON.stringify(body));
  assert.equal(fixture.calls.length, 0);
});

test("last-person choices are typed and replacement identity is mandatory before remove or transfer", async () => {
  for (const options of [{ method: "PATCH" }, { transfer: true }]) {
    const fixture = harness();
    for (const change of [{ lastSeatChoice: "delete" }, { lastSeatChoice: ["archive"] }, { lastSeatChoice: 1 },
      { lastSeatChoice: "replace" }, { lastSeatChoice: "replace", replacementMemberId: " " },
      { lastSeatChoice: "replace", replacementMemberId: 42 },
    ]) assert.equal((await fixture.run({ circleId, memberId, assignmentId: "12", ...change }, options)).status, 400);
    assert.equal(fixture.calls.length, 0);
    const response = await fixture.run({ circleId, memberId, assignmentId: "12", lastSeatChoice: "replace", replacementMemberId: "replacement" }, options);
    assert.equal(response.status, options.transfer ? 201 : 200);
    assert.equal(fixture.calls[0].input.actorAuthUserId, "authenticated-admin");
    assert.equal(fixture.calls[0].input.lastSeatChoice, "replace");
    assert.equal(fixture.calls[0].input.replacementMemberId, "replacement");
  }
});
