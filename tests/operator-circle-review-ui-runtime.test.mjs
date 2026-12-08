import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";
const require = createRequire(import.meta.url);
const nodes = element => !element || typeof element !== "object" ? [] : Array.isArray(element) ? element.flatMap(nodes) : [element, ...nodes(element.props?.children)];
const text = element => element == null || typeof element === "boolean" ? "" : Array.isArray(element) ? element.map(text).join("") : typeof element === "object" ? text(element.props?.children) : String(element);
const ok = payload => ({ ok: true, json: async () => payload });
const review = { id: "review-1", memberId: "member-1", memberName: "Member One", circleId: "target-circle", circleName: "Birch", reason: "Keep the couple together", previousAssignmentId: "12", fromCircleId: "source-circle" };
function harness(props = {}, post = async () => ok({ transfer: { id: "15" } })) {
  const hooks = [], calls = [];
  let cursor = 0, effects = [], refreshes = 0;
  const code = ts.transpileModule(readFileSync(new URL("../src/components/platform/CirclePlacementReviewQueue.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const output = { exports: {} };
  new Function("require", "module", "exports", "fetch", code)(name => {
    if (name === "react") return { ...React,
      useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial }; },
      useState(initial) { const index = cursor++; if (!(index in hooks)) hooks[index] = initial; return [hooks[index], value => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }]; },
      useEffect(effect, deps) { const index = cursor++; const prior = hooks[index]; if (!prior || deps.some((dep, i) => dep !== prior[i])) { hooks[index] = deps; effects.push(effect); } },
    };
    if (name === "react/jsx-runtime") return require(name);
    if (name === "@/components/platform/operatorStyles") return { OPERATOR_BUTTON_CLASS: "button", OPERATOR_FIELD_CLASS: "field" };
    if (name === "next/navigation") return { useRouter: () => ({ refresh() { refreshes++; } }) };
    throw new Error(`Unexpected dependency: ${name}`);
  }, output, output.exports, async (url, options) => {
    if (!options.method) { calls.push({ method: "GET", url }); return ok({ reviews: [review] }); }
    calls.push({ method: options.method, url, body: JSON.parse(options.body) });
    return post();
  });
  const defaults = { affiliates: [{ id: "founder", name: "Founder" }], seats: [{ circleId: "source-circle", memberId: "member-1" }] };
  function draw() { cursor = 0; effects = []; const tree = output.exports.default({ ...defaults, ...props }); effects.forEach(effect => effect()); return tree; }
  const select = label => nodes(draw()).find(node => node.type === "select" && node.props["aria-label"] === label);
  const button = label => nodes(draw()).find(node => node.type === "button" && text(node) === label);
  return { draw, calls, select, button, refreshes: () => refreshes, async load() { draw(); await new Promise(resolve => setImmediate(resolve)); return draw(); } };
}

test("capacity transfer approval requires the empty-Circle decision and guards duplicate requests", async () => {
  let finish;
  const fixture = harness({}, () => new Promise(resolve => { finish = resolve; }));
  await fixture.load();
  assert.equal(fixture.button("Approve and place").props.disabled, true);
  await fixture.button("Approve and place").props.onClick();
  assert.equal(fixture.calls.filter(call => call.method === "POST").length, 0);
  fixture.select("Last member decision for Member One").props.onChange({ target: { value: "replace" } });
  assert.equal(fixture.button("Approve and place").props.disabled, true);
  fixture.select("Replacement founder or admin for Member One").props.onChange({ target: { value: "founder" } });
  const approve = fixture.button("Approve and place");
  const pending = approve.props.onClick();
  await approve.props.onClick();
  const posts = fixture.calls.filter(call => call.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/ops/circle-transfers");
  assert.equal(posts[0].body.lastSeatChoice, "replace");
  assert.equal(posts[0].body.replacementMemberId, "founder");
  assert.equal(posts[0].body.reviewId, review.id);
  assert.equal(fixture.button("Decline").props.disabled, true);
  finish(ok({ transfer: { id: "15" } }));
  await pending;
  assert.match(text(fixture.draw()), /Exception approved and placement saved/);
  assert.equal(fixture.refreshes(), 1);
});

test("decline does not require a last-seat choice and preview does not load live reviews", async () => {
  const fixture = harness();
  await fixture.load();
  assert.equal(fixture.button("Decline").props.disabled, false);
  await fixture.button("Decline").props.onClick();
  assert.deepEqual(fixture.calls.at(-1), { url: "/api/ops/circle-placement-reviews", method: "POST", body: { action: "decline", reviewId: review.id } });
  const preview = harness({ preview: true });
  await preview.load();
  assert.deepEqual(preview.calls, []);
});
