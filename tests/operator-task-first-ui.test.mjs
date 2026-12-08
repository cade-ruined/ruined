import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const Link = { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) };
const Frame = { __esModule: true, default: ({ children }) => React.createElement("main", null, children) };
const styles = new Proxy({}, { get: () => "control" });
function load(path, dependencies = {}) {
  const output = ts.transpileModule(source(path), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", "window", output)((name) => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (name === "react/jsx-runtime") return require(name);
    if (name === "react") return React;
    if (name === "@/components/platform/CirclePlacementRecommendations") return { __esModule: true, default: () => null };
    if (name === "next/link") return Link;
    if (name === "@/components/platform/OperatorPageFrame") return Frame;
    if (name === "@/components/platform/OperatorDialog") return { __esModule: true, default: "operator-dialog" };
    if (name === "@/components/platform/OperatorMessagesTabs") return load("src/components/platform/OperatorMessagesTabs.tsx");
    if (name === "@/components/platform/operatorStyles") return styles;
    throw new Error(`Unexpected task-first UI dependency: ${name}`);
  }, cjsModule, cjsModule.exports, { history: { state: null, replaceState() {} } });
  return cjsModule.exports;
}
function nodes(node) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}
function text(node) {
  if (node == null || typeof node === "boolean") return "";
  if (Array.isArray(node)) return node.map(text).join("");
  return typeof node === "object" ? text(node.props?.children) : String(node);
}
function hookFixture(path, props, dependencies = {}, exportName = "default") {
  const slots = [];
  let cursor = 0;
  let refreshes = 0;
  const hooks = {
    ...React, useEffect() {}, useMemo: (fn) => fn(),
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
  };
  const Component = load(path, { ...dependencies, react: hooks, "next/navigation": { useRouter: () => ({ refresh() { refreshes++; } }) } })[exportName];
  const draw = () => { cursor = 0; return Component(props); };
  const button = (label) => {
    const result = nodes(draw()).find((node) => node.type === "button" && text(node) === label);
    assert.ok(result, `button ${label} exists`);
    return result;
  };
  return { draw, button, refreshes: () => refreshes };
}
function captureRequests(t, handler = () => Response.json({ dispatch: { recipientCount: 1 } })) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, ...options });
    return handler(requests.at(-1), requests.length);
  });
  t.mock.method(globalThis, "FormData", function(form) { return { get: (key) => form.fields[key] ?? null }; });
  return requests;
}
const event = (fields) => ({ preventDefault() {}, currentTarget: { fields, reset() {} } });
const data = { blocks: [], circles: [{ id: "circle-one", label: "Circle One" }], members: [{ id: "member-one", label: "Example Member" }], history: [] };
const notificationDeps = { "@/lib/platform/ops-notification-model": load("src/lib/platform/ops-notification-model.ts") };
function notificationFixture(props = {}) {
  return hookFixture("src/components/platform/OperatorNotificationCenter.tsx", { data, ...props }, notificationDeps);
}
const draft = { audience: "member:member-one", notificationType: "reminder", title: "A private reminder", body: "Bring your journal.", actionLabel: "Open Circle", actionUrl: "/my/circle" };
function reviewNotification(fixture, fields = draft) {
  if (!nodes(fixture.draw()).some((node) => node.type === "form")) fixture.button("Write notification").props.onClick();
  nodes(fixture.draw()).find((node) => node.type === "form").props.onSubmit(event(fields));
}

test("notifications open a focused composer from history, require an audience, and cannot send during review", async (t) => {
  const requests = captureRequests(t);
  const f = notificationFixture();
  const initial = nodes(f.draw());
  assert.equal(initial.some((node) => node.type === "details"), false);
  assert.ok(initial.some((node) => node.props?.id === "notification-history"));
  assert.equal(initial.some((node) => node.type === "form"), false);
  f.button("Write notification").props.onClick();
  assert.equal(nodes(f.draw()).find((node) => node.type === "operator-dialog").props.returnFocusId, "open-write-notification");
  const audience = nodes(f.draw()).find((node) => node.type === "select" && node.props.name === "audience");
  assert.equal(audience.props.defaultValue, "");
  assert.equal(audience.props.required, true);
  reviewNotification(f, { ...draft, audience: "" });
  assert.match(text(f.draw()), /Choose the intended audience/);
  assert.equal(nodes(f.draw()).some((node) => node.props?.onClick?.name === "sendNotification"), false);
  reviewNotification(f);
  assert.equal(nodes(f.draw()).find((node) => node.type === "form").props.hidden, true);
  assert.match(text(f.draw()), /Example Member/);
  assert.equal(requests.length, 0);
  await f.button("Send notification").props.onClick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/ops/notifications");
  assert.deepEqual(JSON.parse(requests[0].body), {
    actionLabel: "Open Circle", actionUrl: "/my/circle", body: draft.body,
    showOnNextVisit: false,
    notificationType: "reminder", targetId: "member-one", targetType: "member", title: draft.title,
  });
  assert.match(text(f.draw()), /No email or text message was sent/);
  assert.equal(nodes(f.draw()).some((node) => node.props?.["aria-label"] === "Review notification before sending"), false);
});

test("editing invalidates notification review; failed delivery can retry unchanged payload with the same key", async (t) => {
  const requests = captureRequests(t, () => { throw new Error("Network unavailable"); });
  const f = notificationFixture();
  reviewNotification(f);
  nodes(f.draw()).find((node) => node.type === "form").props.onChange();
  assert.equal(nodes(f.draw()).some((node) => node.props?.["aria-label"] === "Review notification before sending"), false);
  reviewNotification(f);
  await f.button("Send notification").props.onClick();
  assert.equal(f.button("Send notification").props.disabled, false, "transport failure never leaves the form busy forever");
  assert.match(text(f.draw()), /Network unavailable/);
  await f.button("Send notification").props.onClick();
  assert.equal(requests[0].headers["Idempotency-Key"], requests[1].headers["Idempotency-Key"]);
  f.button("Back to editing").props.onClick();
  reviewNotification(f, { ...draft, body: "Updated reminder." });
  await f.button("Send notification").props.onClick();
  assert.notEqual(requests[1].headers["Idempotency-Key"], requests[2].headers["Idempotency-Key"]);
});

test("notification preview supports review but its handler cannot send even if invoked directly", async (t) => {
  const requests = captureRequests(t);
  const f = notificationFixture({ preview: true });
  reviewNotification(f);
  assert.equal(f.button("Send notification").props.disabled, true);
  await f.button("Send notification").props.onClick();
  assert.equal(requests.length, 0);
  assert.match(text(f.draw()), /Preview — notifications are not sent/);
});

test("announcements open drafting in a dialog and require an explicit audience review before publishing", () => {
  const Create = () => null;
  const Publish = () => null;
  const f = hookFixture("src/components/platform/OperatorAnnouncements.tsx", {
    announcements: [{ announcementId: "draft-one", version: 1, title: "For this Circle", body: "Details", state: "draft", publishedAt: null, targetLabel: "Circle One" }],
    audienceOptions: data, canManage: true, preview: true,
  }, {
    "@/components/platform/OperatorEmptyState": { __esModule: true, default: () => null },
    "@/components/platform/StateLabel": { __esModule: true, default: () => null },
    "@/components/platform/OperatorWorkActions": { OperatorAnnouncementCreateAction: Create, OperatorAnnouncementPublishAction: Publish, OperatorAnnouncementCloseAction: () => null },
  });
  assert.equal(nodes(f.draw()).some((node) => node.type === "details"), false);
  assert.equal(nodes(f.draw()).some((node) => node.type === Publish), false);
  assert.equal(nodes(f.draw()).some((node) => node.type === Create), false);
  f.button("Write announcement").props.onClick();
  assert.equal(nodes(f.draw()).find((node) => node.type === Create).props.preview, true);
  assert.equal(nodes(f.draw()).find((node) => node.type === Create).props.compact, true);
  nodes(f.draw()).find((node) => node.type === "operator-dialog").props.onClose();
  f.button("Review & publish").props.onClick();
  assert.match(text(f.draw()), /Publish to Circle One/);
  assert.match(text(f.draw()), /You can retract it later/);
  assert.equal(nodes(f.draw()).find((node) => node.type === Publish).props.preview, true);
  f.button("Cancel review").props.onClick();
  assert.equal(nodes(f.draw()).some((node) => node.type === Publish), false);
});

test("all preview member corrections, notes, tasks, and announcement handlers stop before FormData or fetch", async (t) => {
  const requests = captureRequests(t);
  const paths = [
    ["OperatorMemberActions", "OperatorNoteAction"], ["OperatorMemberActions", "OperatorTaskCreateAction"],
    ["OperatorMemberActions", "OperatorOverrideAction"], ["OperatorWorkActions", "OperatorAnnouncementCreateAction"],
    ["OperatorWorkActions", "OperatorAnnouncementPublishAction"],
  ];
  for (const [file, exportName] of paths) {
    const f = hookFixture(`src/components/platform/${file}.tsx`, { preview: true, memberId: "member-one", lifecycleVersion: 1, announcementId: "one", audienceOptions: data }, {}, exportName);
    const form = nodes(f.draw()).find((node) => node.type === "form");
    if (form) await form.props.onSubmit({ preventDefault() {}, get currentTarget() { throw new Error("Preview must not collect mutation data"); } });
    else await f.button("Publish").props.onClick();
    assert.match(text(f.draw()), /Preview/);
  }
  assert.deepEqual(requests, []);
});

test("published Academy revisions have a direct publish control; unused draft retirement requires review", async (t) => {
  const requests = captureRequests(t, () => Response.json({ resource: {} }));
  const props = { resourceId: "lesson-one", revision: 3, status: "published", hasUnpublishedChanges: true };
  const live = hookFixture("src/components/platform/OperatorAcademyActions.tsx", props, {}, "OperatorAcademyResourceStateActions");
  await live.button("Publish latest changes").props.onClick();
  assert.deepEqual(JSON.parse(requests[0].body), { action: "publish", expectedRevision: 3 });
  assert.equal(requests.length, 1, "No unpublish request is necessary");
  const draft = hookFixture("src/components/platform/OperatorAcademyActions.tsx", { ...props, status: "draft", preview: true }, {}, "OperatorAcademyResourceStateActions");
  draft.button("Discard draft").props.onClick();
  assert.match(text(draft.draw()), /history is retained/);
  await draft.button("Confirm discard").props.onClick();
  assert.equal(requests.length, 1, "Preview retirement never writes");
});

test("editing an announcement preserves its audience unless explicitly changed and sends the reviewed version", async (t) => {
  const requests = captureRequests(t, () => Response.json({ announcement: {} }));
  const announcement = { announcementId: "one", version: 4, title: "Old title", body: "Old body", targetLabel: "Circle One", state: "draft" };
  const f = hookFixture("src/components/platform/OperatorWorkActions.tsx", { announcement, audienceOptions: data }, {}, "OperatorAnnouncementCreateAction");
  await nodes(f.draw()).find((node) => node.type === "form").props.onSubmit(event({ title: "New title", body: "New body", audience: "keep:" }));
  assert.equal(requests[0].method, "PATCH");
  assert.deepEqual(JSON.parse(requests[0].body), { action: "edit", expectedVersion: 4, title: "New title", body: "New body" });
});

test("announcement retraction needs confirmation and a reason; preview confirmation never sends", async (t) => {
  const requests = captureRequests(t, () => Response.json({ announcement: {} }));
  const announcement = { announcementId: "one", version: 4, title: "Published", body: "Body", state: "published" };
  const f = hookFixture("src/components/platform/OperatorWorkActions.tsx", { announcement }, {}, "OperatorAnnouncementCloseAction");
  f.button("Retract post").props.onClick();
  assert.equal(requests.length, 0);
  assert.equal(f.button("Confirm retraction").props.disabled, true);
  nodes(f.draw()).find((node) => node.type === "textarea").props.onChange({ target: { value: "Wrong event date" } });
  await f.button("Confirm retraction").props.onClick();
  assert.deepEqual(JSON.parse(requests[0].body), { action: "retract", expectedVersion: 4, reason: "Wrong event date" });
  const preview = hookFixture("src/components/platform/OperatorWorkActions.tsx", { announcement, preview: true }, {}, "OperatorAnnouncementCloseAction");
  preview.button("Retract post").props.onClick();
  await preview.button("Confirm retraction").props.onClick();
  assert.equal(requests.length, 1);
});

test("profile details are read-first, edits stop preview writes and recover from a failed transport", async (t) => {
  const requests = captureRequests(t, () => { throw new Error("Network unavailable"); });
  const profile = { preferredName: "Example", displayName: "Example Member", apparelTopSize: "XL", version: 3 };
  const deps = { "@/lib/membership/phone": { SHIPPING_COUNTRY_OPTIONS: [{ code: "US", name: "United States" }] } };
  const preview = hookFixture("src/components/platform/OperatorProfileSupport.tsx", { memberId: "member-one", profile, preview: true }, deps);
  assert.equal(nodes(preview.draw()).some((node) => node.type === "details"), false);
  assert.equal(nodes(preview.draw()).some((node) => node.type === "form"), false);
  preview.button("Edit profile detail").props.onClick();
  await nodes(preview.draw()).find((node) => node.type === "form").props.onSubmit({ preventDefault() {}, get currentTarget() { throw new Error("Preview read"); } });
  assert.equal(requests.length, 0);
  const f = hookFixture("src/components/platform/OperatorProfileSupport.tsx", { memberId: "member-one", profile }, deps);
  assert.match(text(f.draw()), /Apparel sizeXL.*Location.*Shipping/s);
  assert.equal(nodes(f.draw()).filter((node) => node.type === "dt").some((node) => /Preferred name|Mobile/.test(text(node))), false, "Contact owns name and phone; the support snapshot does not duplicate them");
  assert.equal(nodes(f.draw()).some((node) => node.type === "form"), false);
  f.button("Edit profile detail").props.onClick();
  assert.ok(nodes(f.draw()).some((node) => node.type === "option" && node.props.value === "preferredName"), "all correction fields remain available on demand");
  await nodes(f.draw()).find((node) => node.type === "form").props.onSubmit(event({ value: "Updated", reason: "Confirmed with member" }));
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].body), { preferredName: "Updated", expectedVersion: 3, reason: "Confirmed with member" });
  assert.equal(f.button("Correct Preferred name").props.disabled, false);
  assert.match(text(f.draw()), /Reload saved profile before retrying/);
  f.button("Cancel").props.onClick();
  assert.equal(nodes(f.draw()).some((node) => node.type === "form"), false);
  assert.equal(requests.length, 1);
});

test("member record action anchors have visible authorized destinations and never add global permissions", () => {
  const preview = load("src/lib/platform/ops-preview.ts");
  const record = preview.getPreviewOpsMemberRecord("preview-01");
  const component = () => null;
  const Referrals = () => null;
  const Record = load("src/components/platform/OperatorMemberRecord.tsx", {
    "@/lib/membership/operator-registration-progress": load("src/lib/membership/operator-registration-progress.ts"),
    "@/components/platform/CirclePlacementRecommendations": { __esModule: true, default: () => null },
    "@/lib/platform/operator-return-location": load("src/lib/platform/operator-return-location.ts"),
    "@/lib/platform/operator-member-guidance": load("src/lib/platform/operator-member-guidance.ts"),
    "@/components/platform/OperatorMemberActions": { OperatorNoteAction: component, OperatorTaskCreateAction: component, OperatorOverrideAction: component },
    "@/components/platform/OperatorMemberArchiveAction": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberDeleteAction": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberCalendarInvitations": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberPaymentMethod": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberCheckout": { __esModule: true, default: component },
    "@/components/platform/OperatorSavedMemberPayment": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberSetup": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberCheckpoints": { __esModule: true, default: component },
    "@/components/platform/OperatorMemberReferrals": { __esModule: true, default: Referrals },
    "@/components/platform/OperatorMemberWorkspace": { __esModule: true, default: ({ children }) => React.createElement("div", null, children) },
    "@/components/platform/OperatorMemberAvatar": { __esModule: true, default: () => null },
    "@/components/platform/OperatorProfileSupport": { __esModule: true, default: component },
    "@/components/platform/OperatorProgress": { __esModule: true, default: component },
    "@/components/platform/StateLabel": { __esModule: true, default: component },
  }).default;
  record.operational.tasks[0].assignedTo = "Libby Zaritsky";
  const tree = Record({ record, preview: true, publicProfileHref: "/journal/consented-profile" });
  assert.match(text(tree), /Claimed by Libby Zaritsky/);
  const unclaimed = Record({ record: { ...record, operational: { ...record.operational, tasks: [{ ...record.operational.tasks[0], assignedTo: null }] } } });
  assert.match(text(unclaimed), /Unclaimed/);
  const list = nodes(tree);
  const publicLink = list.find(node => text(node) === "View public profile ↗");
  assert.equal(publicLink.props.href, "/journal/consented-profile");
  assert.equal(publicLink.props.target, "_blank");
  assert.equal(nodes(Record({ record })).some(node => text(node) === "View public profile ↗"), false, "unavailable profiles never get a fabricated link");
  for (const id of ["new-member-task", "new-member-note"]) {
    assert.ok(list.some((node) => node.type === "a" && node.props.href === `#${id}`));
    assert.ok(list.some((node) => node.props?.id === id));
  }
  const disclosures = list.filter((node) => node.type === "details");
  assert.deepEqual(disclosures.map((node) => node.props["aria-labelledby"]), ["member-next-step-guidance", "member-service-details", "member-state-details", "member-deletion-heading"], "guidance, service details, diagnostic states and permanent deletion can collapse");
  for (const disclosure of disclosures) {
    assert.equal(disclosure.props.open, disclosure.props["aria-labelledby"] === "member-service-details" ? true : undefined);
    assert.equal(nodes(disclosure).some((node) => ["new-member-task", "new-member-note"].includes(node.props?.id) || node.type === "a"), false, "work actions remain outside optional guidance");
  }
  assert.equal(list.filter((node) => node.type === component && Object.hasOwn(node.props, "memberId")).every((node) => node.props.preview), true);
  const restricted = Record({ record: { ...record, access: { ...record.access, roles: ["guide"], capabilities: [] } } });
  assert.equal(nodes(restricted).some((node) => node.props?.id === "new-member-task"), false);
  assert.equal(nodes(restricted).some((node) => node.props?.id === "new-member-note"), false);
  assert.doesNotMatch(renderToStaticMarkup(restricted), /Record a state correction/);
  assert.equal(list.some(node => node.type === Referrals), true);
  assert.equal(nodes(restricted).some(node => node.type === Referrals), false, "referral records stay administrator-only");
});

test("operator guide distinguishes email allowance, acceptance, member placement, and explicit communication review", () => {
  const guide = source("docs/operator-admin-sop.md");
  assert.match(guide, /Where to click first/);
  assert.match(guide, /does not send an invitation email or create their sign-in account/);
  assert.match(guide, /Review notification → Send notification/);
  assert.match(guide, /Circle placement.*Operator access/s);
  const memberPage = source("app/ops/members/page.tsx");
  assert.match(memberPage, /context\.role === "ops_admin" && \(context\.state === "preview" \|\| context\.viewer\)/);
  assert.match(memberPage, /<OperatorPeopleWorkspace pendingJoining=\{actions\}/);
  assert.match(source("src/components/platform/OperatorPeopleWorkspace.tsx"), /id="allow-member-email"/);
  assert.doesNotMatch(memberPage, /<details/);
});

test("admin-preview allowance demonstrates sample joining and removal without identity reads or network", async (t) => {
  const requests = captureRequests(t);
  const fixture = hookFixture("src/components/platform/OpsActions.tsx", { preview: true }, {}, "OpsInvitationActions");
  const tree = fixture.draw();
  assert.match(text(tree), /email allowances are not changed/i);
  assert.equal(fixture.button("Add member").props.disabled, false);
  assert.equal(nodes(tree).find((node) => node.props?.id === "ops-invitation-email").props.readOnly, true);
  await nodes(tree).find((node) => node.type === "form").props.onSubmit({
    preventDefault() {},
    get currentTarget() { throw new Error("Preview must return before reading submitted identity"); },
  });
  assert.match(nodes(fixture.draw()).find((node) => node.props?.id === "member-share-message").props.value, /^PREVIEW — SAMPLE ONLY/);
  assert.equal(fixture.button("Copy message").props.disabled, false);
  fixture.button("Remove a pending allowance").props.onClick();
  fixture.button("Confirm removal").props.onClick();
  assert.equal(requests.length, 0);
});
