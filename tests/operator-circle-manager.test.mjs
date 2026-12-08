import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseFragment } from "parse5";
import ts from "typescript";

const require = createRequire(import.meta.url);
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const noNetwork = () => { throw new Error("No real network is allowed in Circle manager tests"); };
const link = { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) };
function load(path, dependencies = {}, request = noNetwork, environment = {}) {
  const output = ts.transpileModule(source(path), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", "fetch", "window", "document", output)((name) => {
    if (Object.hasOwn(dependencies, name)) return dependencies[name];
    if (name === "next/link") return link;
    if (name === "@/components/platform/CirclePlacementRecommendations" || name === "@/components/platform/CirclePlacementReviewQueue") return { __esModule: true, default: () => null };
    if (name === "@/components/platform/OperatorDialog") return { __esModule: true, default: ({ children }) => children };
    if (name === "next/navigation") return { useRouter: () => ({ refresh() {} }) };
    if (name === "react" || name === "react/jsx-runtime") return require(name);
    throw new Error(`Unexpected Circle manager dependency: ${name}`);
  }, cjsModule, cjsModule.exports, request, environment.window, environment.document);
  return cjsModule.exports;
}
const styles = load("src/components/platform/operatorStyles.ts");
const actions = load("src/components/platform/OpsActions.tsx", { "@/components/platform/operatorStyles": styles });
const dependencies = {
  "@/components/platform/operatorStyles": styles,
  "@/components/platform/OpsActions": { getCirclePlacementIssue: actions.getCirclePlacementIssue },
  "@/components/platform/StateLabel": { __esModule: true, default: ({ state }) => React.createElement("span", null, state) },
  "@/components/platform/OperatorDialog": { __esModule: true, default: ({ children, title }) => React.createElement("dialog", { "aria-label": title }, children) },
  "@/components/platform/OperatorMemberAvatar": { __esModule: true, default: ({ memberId }) => React.createElement("span", { "data-avatar-member": memberId }) },
};
const firstCircle = {
  id: "11111111-1111-4111-8111-111111111111", name: "Circle 01", slug: "circle-01", status: "forming",
  activeMembers: 1, capacity: 20, blockId: "block-1", blockName: "Block 01", blockStatus: "forming",
  shaper: { name: "Shaper One", authUserId: "shaper-1", assignmentId: "staff-1", assignedAt: "2026-09-01T00:00:00Z" }, resources: [{ resourceId: "resource-1", label: "Circle resource" }],
};
const secondCircle = { ...firstCircle, id: "22222222-2222-4222-8222-222222222222", name: "Circle 02", slug: "circle-02", status: "active", shaper: null };
const candidate = {
  memberId: "33333333-3333-4333-8333-333333333333", name: "New Member", email: "new@example.test",
  accountState: "active", billingState: "active", programState: "onboarding", circleName: null, circleStatus: null,
  blockName: null, blockStatus: null, artifactState: "not_started", foundationsState: "in_progress", foundationsProgress: 30, nextAction: "Choose a Circle",
};
const firstAssignment = {
  assignmentId: "101", assignedAt: "2026-09-01T00:00:00Z", circleId: firstCircle.id,
  memberId: "44444444-4444-4444-8444-444444444444", name: "First Member", email: "first@example.test",
  accountState: null, billingState: null, programState: null,
};
const secondAssignment = { ...firstAssignment, assignmentId: "102", circleId: secondCircle.id, memberId: "55555555-5555-4555-8555-555555555555", name: "Other Member", email: "other@example.test", accountState: "suspended", billingState: "ended", programState: "paused" };
const defaults = {
  initialCircles: [firstCircle, secondCircle], initialAssignments: [firstAssignment, secondAssignment],
  candidates: [candidate], candidateTotal: 1, memberQuery: "", preview: false,
};
const Manager = load("src/components/platform/OperatorCirclesManager.tsx", dependencies).default;
const attr = (node, name) => node.attrs?.find((item) => item.name === name)?.value;
const elements = (node) => [node, ...(node.childNodes ?? []).flatMap(elements)].filter((item) => item.tagName);
const byId = (node, id) => elements(node).find((item) => attr(item, "id") === id);
const visibleText = (node) => node.nodeName === "#text" ? node.value : (node.childNodes ?? []).map(visibleText).join("");
const render = (props = {}) => parseFragment(renderToStaticMarkup(React.createElement(Manager, { ...defaults, ...props })));

test("a selected member outside search results is labeled without inflating match counts", () => {
  const tree = render({ initialCircleId: firstCircle.id, initialMemberId: candidate.memberId, pinnedMemberId: candidate.memberId, candidateTotal: 0, memberQuery: "unmatched" });
  assert.match(visibleText(tree), /0 matches for “unmatched” · Selected member also shown/);
  assert.match(visibleText(tree), /Selected from member profile/);
  assert.ok(elements(tree).some((node) => node.tagName === "button" && attr(node, "aria-label") === `Add ${candidate.name} to ${firstCircle.name}`));
});
function nodes(element) {
  if (!element || typeof element !== "object") return [];
  if (Array.isArray(element)) return element.flatMap(nodes);
  return [element, ...nodes(element.props?.children)];
}
function visibleNodes(element) {
  if (!element || typeof element !== "object") return [];
  if (Array.isArray(element)) return element.flatMap(visibleNodes);
  if (element.props?.hidden) return [];
  return [element, ...visibleNodes(element.props?.children)];
}
function text(element) {
  if (element == null || typeof element === "boolean") return "";
  if (Array.isArray(element)) return element.map(text).join("");
  return typeof element === "object" ? text(element.props?.children) : String(element);
}
const ok = (payload) => ({ ok: true, json: async () => payload });
function harness(overrides = {}, request = async () => { throw new Error("Unexpected simulated request"); }, environment = {}) {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let effects = [];
  let props = { ...defaults, ...overrides };
  let refreshes = 0;
  const calls = [];
  const navigations = [];
  const mockedReact = { ...React,
    useRef(initial) { const index = cursor++; return hooks[index] ??= { current: initial }; },
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [hooks[index], (next) => {
        const value = typeof next === "function" ? next(hooks[index]) : next;
        if (!Object.is(value, hooks[index])) { hooks[index] = value; dirty = true; }
      }];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = hooks[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous[i]))) {
        hooks[index] = deps;
        effects.push(effect);
      }
    },
  };
  const Component = load("src/components/platform/OperatorCirclesManager.tsx", {
    ...dependencies, react: mockedReact,
    "next/navigation": { useRouter: () => ({ refresh() { refreshes++; }, push(href, options) { navigations.push({ href, options }); }, replace(href, options) { navigations.push({ href, options }); } }) },
  }, async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return request(url, options);
  }, environment).default;
  function draw() {
    let tree;
    for (let attempt = 0; attempt < 8; attempt++) {
      cursor = 0; dirty = false; effects = [];
      tree = Component(props);
      effects.forEach((effect) => effect());
      if (!dirty) return tree;
    }
    throw new Error("Circle manager did not settle after effects");
  }
  function button(label, tree = draw()) {
    const matches = (node) => node.type === "button" && (node.props["aria-label"] === label || text(node).trim() === label);
    // Prefer what an operator can actually click when a hidden creation form
    // and an open confirmation both contain Cancel. Retain the fallback for
    // tests that deliberately invoke disabled/hidden handlers adversarially.
    const result = visibleNodes(tree).find(matches) ?? nodes(tree).find(matches);
    assert.ok(result, `button ${label} exists`);
    return result;
  }
  function click(label) { return button(label).props.onClick(); }
  function addForm(circle, tree = draw()) {
    const roster = nodes(tree).find((node) => node.props?.id === `roster-${circle.id}`);
    const result = nodes(roster).find((node) => node.type === "form" && node.props.onSubmit && node.props["data-member-id"]);
    assert.ok(result, `add form for ${circle.name} exists`);
    return result;
  }
  function dialog(tree = draw()) {
    const result = nodes(tree).find((node) => node.type === dependencies["@/components/platform/OperatorDialog"].default && node.props.open);
    assert.ok(result, "the selected Circle has one open management dialog");
    return result;
  }
  return {
    draw, button, click, addForm, dialog, calls, navigations, refreshes: () => refreshes,
    close() { return dialog().props.onClose(); },
    update(changes) { props = { ...props, ...changes }; return draw(); },
    open(circle) { return click(`Manage Circle — ${circle.name}`); },
    select(memberId, circle = firstCircle) { assert.equal(addForm(circle).props["data-member-id"], memberId, "the visible result's form is bound to its own member, without another selector"); },
    submitAdd(circle = firstCircle) { return addForm(circle).props.onSubmit({ preventDefault() {} }); },
    create(name) {
      if (nodes(draw()).find((node) => node.props?.id === "create-circle").props.hidden) click("+ Create a Circle");
      const form = nodes(draw()).find((node) => node.type === "form" && nodes(node).some((child) => child.type === "input" && child.props.name === "name"));
      nodes(form).find((node) => node.type === "input").props.onChange({ target: { value: name } });
      return nodes(draw()).find((node) => node.type === "form" && nodes(node).some((child) => child.type === "input" && child.props.name === "name")).props.onSubmit({ preventDefault() {} });
    },
  };
}

test("compact Circle cards open one dialog without rendering other Circles' controls", () => {
  const page = render();
  const ids = elements(page).map((node) => attr(node, "id")).filter(Boolean);
  assert.equal(new Set(ids).size, ids.length);
  for (const [circle, included, excluded] of [[firstCircle, firstAssignment, secondAssignment], [secondCircle, secondAssignment, firstAssignment]]) {
    const card = byId(page, `circle-${circle.id}`);
    assert.equal(byId(page, `roster-${circle.id}`), undefined);
    const selectedPage = render({ initialCircleId: circle.id });
    const roster = byId(selectedPage, `roster-${circle.id}`);
    assert.ok(roster);
    assert.equal(elements(selectedPage).filter((node) => node.tagName === "dialog").length, 1);
    assert.equal(byId(card, `roster-${circle.id}`), undefined, "management content must not expand a single grid card");
    const memberSearch = byId(roster, `member-search-${circle.id}`);
    assert.ok(memberSearch);
    assert.match(attr(memberSearch, "class"), /scroll-mt-/);
    assert.match(visibleText(roster), new RegExp(included.name));
    assert.doesNotMatch(visibleText(roster), new RegExp(excluded.name));
    const toggle = elements(card).find((node) => attr(node, "aria-label") === `Manage Circle — ${circle.name}`);
    assert.equal(attr(toggle, "aria-expanded"), "false");
    assert.equal(attr(toggle, "aria-haspopup"), "dialog");
    assert.equal(attr(roster, "hidden"), undefined);
    assert.ok(elements(roster).some((node) => attr(node, "href") === `/ops/members/${included.memberId}`));
    assert.ok(elements(roster).some((node) => attr(node, "data-avatar-member") === included.memberId));
  }
  assert.equal(elements(page).some((node) => attr(node, "role") === "dialog"), false);
  assert.ok(byId(page, "assign-member"), "existing external member-placement anchors remain available");
  for (let node = byId(page, "create-circle"); node; node = node.parentNode) assert.notEqual(node.tagName, "details");
  assert.match(visibleText(page), /Shaper One|Block 01/);
});

test("Circle directory remains a responsive grid with the selected workspace in a dialog", () => {
  const page = render({ initialCircleId: secondCircle.id });
  const grid = byId(page, "circle-grid");
  assert.ok(grid);
  const classes = attr(grid, "class").split(/\s+/);
  for (const className of ["grid", "grid-cols-1", "sm:grid-cols-2", "xl:grid-cols-3"]) assert.ok(classes.includes(className), className);
  assert.equal(elements(grid).filter((node) => node.tagName === "article").length, 2);
  const ordered = elements(page);
  for (const circle of [firstCircle, secondCircle]) {
    const card = byId(grid, `circle-${circle.id}`);
    const roster = byId(page, `roster-${circle.id}`);
    assert.ok(card);
    assert.equal(byId(grid, `roster-${circle.id}`), undefined);
    if (circle.id === secondCircle.id) {
      assert.ok(ordered.indexOf(roster) > ordered.indexOf(byId(grid, `circle-${secondCircle.id}`)));
      assert.equal(roster.parentNode.tagName, "dialog");
      assert.equal(attr(roster, "aria-label"), `${circle.name} management`);
    } else assert.equal(roster, undefined);
  }
  assert.equal(byId(page, `roster-${firstCircle.id}`), undefined);
  assert.equal(attr(byId(page, `roster-${secondCircle.id}`), "hidden"), undefined);
  assert.doesNotMatch(visibleText(page), /Manage members/);
});

test("opening an existing populated Circle exposes member search and placement without another disclosure", () => {
  const page = render({ initialCircleId: firstCircle.id });
  const search = byId(page, `member-search-${firstCircle.id}`);
  assert.equal(search.tagName, "section");
  assert.match(visibleText(search), /Add members/);
  for (let node = search; node; node = node.parentNode) {
    assert.notEqual(node.tagName, "details", "Add members must not be hidden in a collapsed disclosure");
    assert.equal(attr(node, "hidden"), undefined);
    if (node.tagName === "fieldset") assert.equal(attr(node, "disabled"), undefined);
  }
  assert.ok(elements(search).some(node => node.tagName === "input" && attr(node, "name") === "memberQuery"));
  const add = elements(search).find(node => node.tagName === "button" && attr(node, "aria-label") === `Add ${candidate.name} to ${firstCircle.name}`);
  assert.ok(add);
  assert.equal(attr(add, "disabled"), undefined);
});

test("one top creation action reveals a single form before the directory, and Cancel preserves the draft", () => {
  const page = render();
  const ordered = elements(page);
  const creation = byId(page, "create-circle");
  const trigger = ordered.find((node) => node.tagName === "button" && attr(node, "aria-controls") === "create-circle");
  assert.equal(ordered.filter((node) => attr(node, "id") === "create-circle").length, 1);
  assert.equal(ordered.filter((node) => node.tagName === "button" && visibleText(node) === "+ Create a Circle").length, 1);
  assert.equal(ordered.filter((node) => node.tagName === "a" && attr(node, "href") === "#create-circle").length, 0);
  assert.equal(attr(trigger, "aria-expanded"), "false");
  assert.equal(attr(creation, "hidden"), "");
  assert.equal(elements(creation).filter((node) => node.tagName === "form").length, 1);
  assert.ok(ordered.indexOf(trigger) < ordered.indexOf(creation));
  assert.ok(ordered.indexOf(creation) < ordered.indexOf(byId(page, "circle-grid")));
  const fixture = harness();
  const panel = () => nodes(fixture.draw()).find((node) => node.props?.id === "create-circle");
  fixture.click("+ Create a Circle");
  assert.equal(panel().props.hidden, false);
  assert.equal(fixture.button("+ Create a Circle").props["aria-expanded"], true);
  nodes(panel()).find((node) => node.type === "input" && node.props.name === "name").props.onChange({ target: { value: "New Circle draft" } });
  fixture.click("Cancel");
  assert.equal(panel().props.hidden, true);
  assert.equal(fixture.button("+ Create a Circle").props["aria-expanded"], false);
  fixture.click("+ Create a Circle");
  assert.equal(nodes(panel()).find((node) => node.type === "input" && node.props.name === "name").props.value, "New Circle draft");
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.navigations, []);
});

test("incoming and subsequent create-circle hashes reveal the same form without creating a record", () => {
  for (const initialHash of ["#create-circle", "#assign-member"]) {
    const listeners = new Map();
    const browserWindow = {
      location: { hash: initialHash },
      addEventListener(name, callback) { listeners.set(name, callback); },
      removeEventListener(name) { listeners.delete(name); },
    };
    const fixture = harness({}, undefined, { window: browserWindow });
    const panel = () => nodes(fixture.draw()).find((node) => node.props?.id === "create-circle");
    assert.equal(panel().props.hidden, initialHash !== "#create-circle");
    browserWindow.location.hash = "#create-circle";
    listeners.get("hashchange")();
    assert.equal(panel().props.hidden, false);
    fixture.click("Cancel");
    assert.equal(panel().props.hidden, true, "a cancelled deep-linked form does not reopen on every render");
    assert.deepEqual(fixture.calls, []);
    assert.deepEqual(fixture.navigations, []);
  }
});

test("opening and switching Circles only changes the viewed roster and clears old removal confirmation", () => {
  const fixture = harness();
  fixture.open(firstCircle);
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  assert.ok(nodes(fixture.draw()).some((node) => node.props?.["aria-label"] === "Confirm member removal"));
  fixture.open(secondCircle);
  const tree = fixture.draw();
  assert.equal(nodes(tree).find((node) => node.props?.id === `roster-${firstCircle.id}`), undefined);
  assert.ok(nodes(tree).find((node) => node.props?.id === `roster-${secondCircle.id}`));
  assert.equal(nodes(tree).filter((node) => node.props?.id?.startsWith("roster-")).length, 1);
  assert.equal(nodes(tree).some((node) => node.props?.["aria-label"] === "Confirm member removal"), false);
  assert.deepEqual(fixture.calls, []);
});

test("closing Circle management clears its confirmation and gives the dialog the correct focus-return target", () => {
  const fixture = harness({ initialCircleId: firstCircle.id });
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  assert.ok(nodes(fixture.draw()).some((node) => node.props?.["aria-label"] === "Confirm member removal"));
  assert.equal(fixture.dialog().props.returnFocusId, `manage-${firstCircle.id}`);
  assert.equal(fixture.dialog().props.title, firstCircle.name);
  assert.equal(fixture.button(`Manage Circle — ${firstCircle.name}`).props.id, fixture.dialog().props.returnFocusId);
  fixture.close();
  const tree = fixture.draw();
  assert.equal(nodes(tree).find((node) => node.props?.id === `roster-${firstCircle.id}`), undefined);
  assert.equal(nodes(tree).some((node) => node.props?.["aria-label"] === "Confirm member removal"), false);
  assert.equal(fixture.button(`Manage Circle — ${firstCircle.name}`).props["aria-expanded"], false);
  assert.deepEqual(fixture.navigations.at(-1), { href: "/ops/circles", options: { scroll: false } });
  assert.deepEqual(fixture.calls, []);
});

test("Circle workspace renders server-loaded resources only for their matching selected Circle", () => {
  const children = React.createElement("div", { "data-resources-for": firstCircle.id }, "First Circle resources");
  const fixture = harness({ initialCircleId: firstCircle.id, children, memberQuery: "A & B", initialMemberId: candidate.memberId });
  const initial = fixture.draw();
  assert.equal(nodes(initial).filter((node) => node.props?.["data-resources-for"]).length, 1);
  const first = nodes(initial).find((node) => node.props?.id === `roster-${firstCircle.id}`);
  assert.match(text(first), /First Circle resources/);
  fixture.open(secondCircle);
  const changed = fixture.draw();
  assert.equal(nodes(changed).some((node) => node.props?.["data-resources-for"]), false, "stale first-Circle controls never appear in the new workspace");
  const second = nodes(changed).find((node) => node.props?.id === `roster-${secondCircle.id}`);
  const loadContext = nodes(second).find((node) => node.props?.href === `/ops/circles?circleId=${secondCircle.id}`);
  assert.ok(loadContext);
  assert.match(text(loadContext), /Load Circle Supporter, meetings & resources/);
  const target = new URL(fixture.navigations.at(-1).href, "https://example.test");
  assert.equal(target.searchParams.get("circleId"), secondCircle.id);
  assert.equal(target.searchParams.get("memberQuery"), "A & B");
  assert.equal(target.searchParams.get("memberId"), candidate.memberId);
  assert.equal(target.hash, "", "Manage Circle opens its dialog without scrolling the page to an old roster anchor");
  assert.deepEqual(fixture.navigations.at(-1).options, { scroll: false });
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.refreshes(), 0);
});

test("every Circle card has one Manage Circle action keyed by ID, even with duplicate names", () => {
  const initialCircles = [firstCircle, { ...secondCircle, name: firstCircle.name }];
  const page = render({ initialCircles });
  const fixture = harness({ initialCircles });
  for (const circle of [firstCircle, secondCircle]) {
    const card = byId(page, `circle-${circle.id}`);
    const actions = elements(card).filter((node) => node.tagName === "button");
    assert.equal(actions.length, 1);
    const action = actions[0];
    assert.ok(action);
    assert.equal(attr(action, "id"), `manage-${circle.id}`);
    assert.equal(attr(action, "aria-haspopup"), "dialog");
    assert.equal(elements(card).some((node) => node.tagName === "a" && /Chat & meetings/.test(visibleText(node))), false);
    for (let node = action; node && node !== card; node = node.parentNode) assert.equal(attr(node, "hidden"), undefined);
    nodes(fixture.draw()).find((node) => node.type === "button" && node.props.id === `manage-${circle.id}`).props.onClick();
    assert.ok(nodes(fixture.draw()).some((node) => node.props?.id === `roster-${circle.id}`));
    assert.deepEqual(fixture.navigations.at(-1), { href: `/ops/circles?circleId=${circle.id}`, options: { scroll: false } });
    nodes(fixture.draw()).find((node) => node.type === "button" && node.props.id === `manage-${circle.id}`).props.onClick();
    assert.ok(nodes(fixture.draw()).some((node) => node.props?.id === `roster-${circle.id}`), "opening the same card keeps its dialog open rather than toggling a hidden panel");
  }
});

test("members appear before selected communications, which never carry into a different Circle workspace", () => {
  const communications = React.createElement("div", { "data-communications-for": firstCircle.id }, "Selected Circle communication controls");
  const fixture = harness({ initialCircleId: firstCircle.id, communications });
  const selected = nodes(fixture.draw()).find((node) => node.props?.id === `roster-${firstCircle.id}`);
  const descendants = nodes(selected);
  const panelIndex = descendants.findIndex((node) => node.props?.id === "circle-communications");
  const firstRosterIndex = descendants.findIndex((node) => node.props?.href === `/ops/members/${firstAssignment.memberId}`);
  assert.ok(firstRosterIndex >= 0 && panelIndex > firstRosterIndex);
  assert.equal(descendants.filter((node) => node.props?.["data-communications-for"]).length, 1);
  fixture.open(secondCircle);
  assert.equal(nodes(fixture.draw()).some((node) => node.props?.["data-communications-for"]), false);
  assert.deepEqual(fixture.calls, []);
});

test("Circle search and status filters are view-only and keep an already open workspace accessible", () => {
  const archived = { ...secondCircle, id: "archived", name: "Past Circle", status: "archived", blockName: "Past Block", shaper: null };
  const fixture = harness({ initialCircles: [firstCircle, secondCircle, archived] });
  const cards = () => nodes(fixture.draw()).filter((node) => node.type === "article").map((node) => node.props.id);
  const query = () => nodes(fixture.draw()).find((node) => node.type === "input" && node.props.placeholder === "Circle, Circle Supporter, or Block");
  const filter = () => nodes(fixture.draw()).find((node) => node.type === "select" && node.props.value === "current");
  assert.deepEqual(cards(), [`circle-${firstCircle.id}`, `circle-${secondCircle.id}`]);
  query().props.onChange({ target: { value: "shaper one" } });
  assert.deepEqual(cards(), [`circle-${firstCircle.id}`]);
  fixture.open(firstCircle);
  filter().props.onChange({ target: { value: "archived" } });
  query().props.onChange({ target: { value: "past block" } });
  assert.deepEqual(cards(), [`circle-${firstCircle.id}`, "circle-archived"]);
  fixture.close();
  assert.deepEqual(cards(), ["circle-archived"]);
  assert.equal(nodes(fixture.draw()).filter((node) => node.props?.id?.startsWith("roster-")).length, 0, "closing the dialog unmounts its controls rather than keeping hidden rosters in the page");
  assert.equal(visibleNodes(fixture.draw()).some((node) => node.props?.id?.startsWith("roster-")), false);
  query().props.onChange({ target: { value: "no matches" } });
  assert.deepEqual(cards(), []);
  assert.match(text(fixture.draw()), /No Circles match/);
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.refreshes(), 0);
});

test("unknown URL targets never create candidate identities or trigger changes", () => {
  const fixture = harness({ initialCircleId: "not-authorized", initialMemberId: "<script>wrong</script>" });
  const tree = fixture.draw();
  assert.equal(nodes(tree).filter((node) => node.type === "select" && node.props.name).every((node) => node.props.value === ""), true);
  assert.equal(nodes(tree).filter((node) => node.props?.id?.startsWith("roster-")).every((node) => node.props.hidden), true);
  assert.doesNotMatch(text(tree), /<script>|wrong/);
  assert.match(text(tree), /selected member is unavailable/);
  assert.deepEqual(fixture.calls, []);
});

test("search preserves the exact Circle and warns when candidates extend beyond the loaded page", () => {
  const page = render({ initialCircleId: secondCircle.id, candidateTotal: 101, memberQuery: "Find this member" });
  const roster = byId(page, `roster-${secondCircle.id}`);
  const search = elements(roster).find((node) => node.tagName === "form" && attr(node, "method") === "get");
  assert.equal(attr(search, "action"), `/ops/circles#member-search-${secondCircle.id}`);
  const searchTarget = byId(roster, `member-search-${secondCircle.id}`);
  assert.ok(searchTarget, "search lands inside the selected Circle, beside its results");
  assert.equal(attr(roster, "hidden"), undefined, "the targeted Circle is open on arrival");
  assert.equal(attr(elements(search).find((node) => attr(node, "name") === "circleId"), "value"), secondCircle.id);
  assert.equal(attr(elements(search).find((node) => attr(node, "name") === "memberQuery"), "value"), "Find this member");
  assert.match(visibleText(roster), /beyond these first results/);
});

test("search results are visible people with direct Add actions, never hidden inside a second dropdown", () => {
  const page = render({ initialCircleId: firstCircle.id, memberQuery: "new" });
  const roster = byId(page, `roster-${firstCircle.id}`);
  assert.equal(elements(roster).some((node) => node.tagName === "select"), false);
  const resultList = elements(roster).find((node) => attr(node, "aria-label") === `Member results for ${firstCircle.name}`);
  assert.match(visibleText(resultList), /New Member.*new@example.test.*Approve placement/s);
  const action = elements(resultList).find((node) => node.tagName === "button");
  assert.equal(attr(action, "disabled"), undefined);
  assert.equal(attr(action, "aria-label"), `Add ${candidate.name} to ${firstCircle.name}`);
});

test("assigned and inactive search matches explain their status instead of vanishing", async () => {
  const assigned = { ...candidate, memberId: secondAssignment.memberId, circleName: secondCircle.name };
  const page = render({ initialCircleId: firstCircle.id, memberQuery: "new", candidates: [assigned] });
  const roster = byId(page, `roster-${firstCircle.id}`);
  assert.match(visibleText(roster), /Already in Circle 02/);
  assert.ok(elements(roster).some((node) => attr(node, "href")?.includes(`circleId=${secondCircle.id}`)));
  const fixture = harness({ initialCircleId: firstCircle.id, candidates: [{ ...candidate, membershipState: "paused" }] });
  assert.match(text(fixture.draw()), /Membership is paused/);
  await fixture.submitAdd();
  assert.deepEqual(fixture.calls, []);
});

test("result pagination and clear search retain the chosen Circle with encoded search text", () => {
  const page = render({ initialCircleId: firstCircle.id, memberQuery: "A & B", candidateTotal: 80, candidatePage: 2, candidatePageCount: 4 });
  const roster = byId(page, `roster-${firstCircle.id}`);
  const links = elements(roster).filter((node) => node.tagName === "a");
  const next = links.find((node) => visibleText(node) === "Next members");
  const target = new URL(attr(next, "href"), "https://example.test");
  assert.equal(target.searchParams.get("circleId"), firstCircle.id);
  assert.equal(target.searchParams.get("memberQuery"), "A & B");
  assert.equal(target.searchParams.get("memberPage"), "3");
  assert.equal(target.hash, `#member-search-${firstCircle.id}`);
  const previous = new URL(attr(links.find((node) => visibleText(node) === "Previous members"), "href"), "https://example.test");
  assert.equal(previous.searchParams.get("memberPage"), null);
  assert.equal(previous.hash, `#member-search-${firstCircle.id}`);
  const clear = new URL(attr(links.find((node) => visibleText(node) === "Clear search"), "href"), "https://example.test");
  assert.equal(clear.searchParams.get("circleId"), firstCircle.id);
  assert.equal(clear.searchParams.has("memberQuery"), false);
  assert.equal(clear.hash, `#member-search-${firstCircle.id}`);
});

test("only eligible unassigned members can be added and occupied or closed Circles have no add form", async () => {
  for (const changes of [{ accountState: "suspended" }, { billingState: "pending" }, { programState: "paused" }, { circleName: "Elsewhere" }]) {
    const fixture = harness({ initialCircleId: firstCircle.id, initialMemberId: candidate.memberId, candidates: [{ ...candidate, ...changes }] });
    assert.equal(fixture.button(`Add ${candidate.name} to ${firstCircle.name}`).props.disabled, true);
    await fixture.submitAdd();
    assert.deepEqual(fixture.calls, []);
  }
  const occupied = harness({ candidates: [{ ...candidate, memberId: firstAssignment.memberId }], initialMemberId: firstAssignment.memberId });
  assert.equal(occupied.button(`Add ${candidate.name} to ${firstCircle.name}`).props.disabled, true);
  await occupied.submitAdd();
  assert.deepEqual(occupied.calls, []);
  for (const circle of [{ ...firstCircle, activeMembers: 10 }, { ...firstCircle, status: "archived" }, { ...firstCircle, status: "completed" }]) {
    const page = render({ initialCircles: [circle], initialCircleId: circle.id });
    assert.equal(elements(byId(page, `roster-${circle.id}`)).some((node) => node.tagName === "select"), false);
  }
});

test("adding posts the exact member and Circle once, then uses the real assignment ID in its roster", async () => {
  let resolve;
  const fixture = harness({ initialCircleId: firstCircle.id }, () => new Promise((done) => { resolve = done; }));
  fixture.select(candidate.memberId);
  const oldForm = fixture.addForm(firstCircle);
  const first = oldForm.props.onSubmit({ preventDefault() {} });
  await oldForm.props.onSubmit({ preventDefault() {} });
  assert.equal(fixture.calls.length, 1, "request guard also covers duplicate clicks before React rerenders");
  assert.equal(fixture.button(`Manage Circle — ${secondCircle.name}`).props.disabled, true);
  assert.equal(fixture.button("+ Create a Circle").props.disabled, true);
  resolve(ok({ assignment: { id: "103", assignedAt: "2026-09-08T00:00:00Z", circleId: firstCircle.id, memberId: candidate.memberId, created: true } }));
  await first;
  assert.deepEqual(fixture.calls, [{ url: "/api/ops/circle-assignments", method: "POST", body: { memberId: candidate.memberId, circleId: firstCircle.id } }]);
  assert.match(text(fixture.draw()), /Refreshing the saved Circle roster/);
  assert.equal(fixture.button(`Manage Circle — ${secondCircle.name}`).props.disabled, true);
  fixture.update({ initialCircles: [{ ...firstCircle, activeMembers: 2 }, secondCircle], initialAssignments: [firstAssignment, secondAssignment, {
    ...candidate, circleId: firstCircle.id, assignmentId: "103", assignedAt: "2026-09-08T00:00:00Z", assignmentKind: "primary",
  }] });
  const addedRow = nodes(fixture.draw()).find((node) => node.type === "li" && nodes(node).some((child) => child.props?.href === `/ops/members/${candidate.memberId}`));
  assert.equal(addedRow.key, "103");
  fixture.click(`Remove ${candidate.name} from ${firstCircle.name}`);
  assert.match(text(fixture.draw()), /New Member.*Circle 01/s);
  assert.equal(fixture.button("Confirm removal").props.disabled, false);
  assert.equal(fixture.refreshes(), 1);
});

function capacityReasonControl(fixture, tree = fixture.draw()) {
  return nodes(tree).find(node => node.type === "textarea" && node.props.maxLength === 1000);
}

test("nineteen-person add has an optional couple reason that requests review without changing the roster", async () => {
  const circle = { ...firstCircle, activeMembers: 19 };
  const reason = "Keep both shared-membership partners in this Circle";
  const fixture = harness({ initialCircleId: circle.id, initialCircles: [circle, secondCircle] }, async () => ok({ review: { id: "review-1" } }));
  const field = capacityReasonControl(fixture);
  assert.ok(field); assert.equal(field.props.required, false);
  assert.match(text(fixture.draw()), /for placing a couple.*A couple would exceed this Circle’s capacity/);
  assert.match(text(fixture.draw()), /Shared-membership partners are placed together\. Both must meet placement requirements/);
  field.props.onChange({ target: { value: reason } });
  assert.equal(text(fixture.button(`Add ${candidate.name} to ${circle.name}`)), "Request exception");
  await fixture.submitAdd(circle);
  assert.deepEqual(fixture.calls, [{ url: "/api/ops/circle-placement-reviews", method: "POST", body: { memberId: candidate.memberId, circleId: circle.id, reason } }]);
  assert.match(text(namedCircle(fixture, circle)), /19 people/);
  assert.equal(nodes(circleRoster(fixture, circle)).some(node => node.type === "li" && node.key === "103"), false);
  assert.equal(fixture.refreshes(), 1);
  assert.equal(capacityReasonControl(fixture).props.value, "", "a completed review request does not leak its reason into the next candidate");
});

test("nineteen-person add stays routine with a blank reason, twenty requires review, and lower counts omit the field", async () => {
  for (const activeMembers of [13, 19, 20]) {
    const circle = { ...firstCircle, activeMembers };
    const fixture = harness({ initialCircleId: circle.id, initialCircles: [circle, secondCircle] }, async () => ok({ assignment: { id: "103", assignedAt: "2026-09-08T00:00:00Z", circleId: circle.id, memberId: candidate.memberId, created: true } }));
    const field = capacityReasonControl(fixture);
    assert.equal(Boolean(field), activeMembers >= 19);
    if (field) assert.equal(field.props.required, activeMembers >= 20);
    if (activeMembers === 20) field.props.onChange({ target: { value: "An approved larger Circle is needed" } });
    await fixture.submitAdd(circle);
    assert.equal(fixture.calls[0].url, activeMembers === 20 ? "/api/ops/circle-placement-reviews" : "/api/ops/circle-assignments");
    assert.equal(fixture.refreshes(), 1);
  }
});

test("removal is a separate confirmation bound to the displayed Circle and preserves the other roster", async () => {
  const fixture = harness({ initialCircleId: secondCircle.id }, async () => ok({ assignment: { circleId: secondCircle.id, circleStatus: "archived", blockId: "block-1", blockStatus: "archived" } }));
  fixture.click(`Remove ${secondAssignment.name} from ${secondCircle.name}`);
  assert.deepEqual(fixture.calls, []);
  assert.match(text(fixture.draw()), /If this leaves Circle 02 empty/);
  chooseLastSeat(fixture, "archive");
  await fixture.click("Confirm removal");
  assert.deepEqual(fixture.calls, [{ url: "/api/ops/circle-assignments", method: "PATCH", body: { memberId: secondAssignment.memberId, circleId: secondCircle.id, assignmentId: secondAssignment.assignmentId, lastSeatChoice: "archive" } }]);
  assert.match(text(fixture.draw()), /Refreshing the saved Circle roster/);
  fixture.update({ initialCircles: [firstCircle, { ...secondCircle, activeMembers: 0, status: "archived" }], initialAssignments: [firstAssignment] });
  const tree = fixture.draw();
  assert.equal(nodes(tree).some((node) => node.props?.href === `/ops/members/${firstAssignment.memberId}`), false, "only the selected roster is mounted");
  assert.equal(nodes(tree).some((node) => node.props?.href === `/ops/members/${secondAssignment.memberId}`), false);
  assert.match(text(tree), /account and history are unchanged/);
  fixture.open(firstCircle);
  assert.ok(nodes(circleRoster(fixture, firstCircle)).some((node) => node.props?.href === `/ops/members/${firstAssignment.memberId}`));
});

test("a changed assignment invalidates an open removal confirmation before sending", async () => {
  const fixture = harness({ initialCircleId: firstCircle.id });
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  fixture.update({ initialAssignments: [{ ...firstAssignment, assignmentId: "new-assignment", circleId: secondCircle.id }, secondAssignment] });
  assert.equal(nodes(fixture.draw()).some((node) => node.type === "button" && text(node) === "Confirm removal"), false);
  assert.equal(nodes(fixture.draw()).some((node) => node.props?.["aria-label"] === "Confirm member removal"), false);
  assert.deepEqual(fixture.calls, []);
});

test("conflict or incomplete responses never report a successful removal or erase a roster entry", async () => {
  for (const response of [
    { ok: false, json: async () => ({ error: "This member's Circle changed. Refresh the roster." }) },
    ok({ assignment: { circleId: secondCircle.id } }),
    ok({ assignment: { circleId: firstCircle.id } }),
    ok({ assignment: { circleId: firstCircle.id, circleStatus: "unknown" } }),
    ok({}),
  ]) {
    const fixture = harness({ initialCircleId: firstCircle.id }, async () => response);
    fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
    chooseLastSeat(fixture);
  await fixture.click("Confirm removal");
    const tree = fixture.draw();
    assert.ok(nodes(tree).some((node) => node.props?.href === `/ops/members/${firstAssignment.memberId}`));
    assert.ok(nodes(tree).some((node) => node.props?.role === "alert"));
    assert.equal(fixture.refreshes(), 0);
  }
});

test("incomplete or mismatched add responses leave the roster and selected member intact", async () => {
  const valid = { id: "103", assignedAt: "2026-09-08T00:00:00Z", circleId: firstCircle.id, memberId: candidate.memberId, created: true };
  for (const payload of [
    {}, { assignment: null }, { assignment: {} },
    ...[{ id: "" }, { created: undefined }, { assignedAt: "invalid" }, { memberId: firstAssignment.memberId }, { circleId: secondCircle.id }].map((change) => ({ assignment: { ...valid, ...change } })),
  ]) {
    const fixture = harness({ initialCircleId: firstCircle.id }, async () => ok(payload));
    fixture.select(candidate.memberId);
    await fixture.submitAdd();
    const tree = fixture.draw();
    assert.equal(nodes(tree).some((node) => node.type === "button" && node.props["aria-label"] === `Remove ${candidate.name} from ${firstCircle.name}`), false);
    assert.ok(nodes(tree).some((node) => node.props?.role === "alert"));
    assert.match(text(tree), /Refresh.*before repeating/s);
    assert.equal(fixture.addForm(firstCircle).props["data-member-id"], candidate.memberId);
    assert.equal(fixture.refreshes(), 0);
  }
});

test("incomplete or mismatched activation responses preserve forming state and the specific confirmation", async () => {
  for (const payload of [
    {}, { circle: null }, { circle: {} },
    ...[{ id: secondCircle.id }, { status: "forming" }, { activeMembers: 0 }, { activeMembers: "1" }].map((change) => ({ circle: { id: firstCircle.id, status: "active", activeMembers: 1, ...change } })),
  ]) {
    const fixture = harness({ initialCircleId: firstCircle.id }, async () => ok(payload));
    fixture.click(`Activate ${firstCircle.name}`);
    await fixture.click("Confirm activation");
    const tree = fixture.draw();
    assert.ok(nodes(tree).some((node) => node.props?.["aria-label"] === "Confirm Circle activation"));
    assert.equal(fixture.button(`Activate ${firstCircle.name}`).props.disabled, false);
    assert.ok(nodes(tree).some((node) => node.props?.role === "alert"));
    assert.match(text(tree), /Shaper One/);
    assert.equal(fixture.refreshes(), 0);
  }
});

test("incomplete creation responses do not invent a new Circle or clear the entered name", async () => {
  const valid = { ...firstCircle, id: "66666666-6666-4666-8666-666666666666", name: "Circle 03", activeMembers: 0 };
  for (const payload of [
    {}, { circle: null }, { circle: {} },
    ...[{ id: "" }, { name: undefined }, { status: "active" }, { capacity: 0 }, { capacity: "10" }, { activeMembers: 1 }].map((change) => ({ circle: { ...valid, ...change } })),
  ]) {
    const fixture = harness({}, async () => ok(payload));
    await fixture.create("Circle 03");
    const tree = fixture.draw();
    assert.equal(nodes(tree).filter((node) => node.type === "article").length, 2);
    assert.equal(nodes(tree).find((node) => node.type === "input" && node.props.name === "name").props.value, "Circle 03");
    assert.ok(nodes(tree).some((node) => node.props?.role === "alert"));
    assert.equal(fixture.refreshes(), 0);
  }
});

test("activation needs members and confirmation, not a first meeting; response preserves Shaper metadata", async () => {
  const fixture = harness({ initialCircleId: firstCircle.id }, async () => ok({ circle: { id: firstCircle.id, status: "active", activeMembers: 1, activated: true } }));
  assert.match(text(fixture.draw()), /You can schedule meetings later/);
  assert.doesNotMatch(text(fixture.draw()), /first meeting.*ready/);
  assert.equal(fixture.button(`Activate ${firstCircle.name}`).props.disabled, false);
  fixture.click(`Activate ${firstCircle.name}`);
  assert.deepEqual(fixture.calls, []);
  await fixture.click("Confirm activation");
  assert.deepEqual(fixture.calls, [{ url: "/api/ops/circles", method: "PATCH", body: { circleId: firstCircle.id } }]);
  assert.match(text(fixture.draw()), /Shaper One/);
  assert.match(text(fixture.draw()), /Members can enter the room once their placement is revealed/);
  const empty = harness({ initialCircles: [{ ...firstCircle, activeMembers: 0 }], initialAssignments: [], initialCircleId: firstCircle.id });
  assert.equal(empty.button(`Activate ${firstCircle.name}`).props.disabled, true);
  empty.click(`Activate ${firstCircle.name}`);
  await empty.click("Confirm activation");
  assert.deepEqual(empty.calls, []);
});

test("creation posts only a name and opens the new forming Circle without assigning or activating", async () => {
  const newCircle = { ...firstCircle, id: "66666666-6666-4666-8666-666666666666", name: "Circle 03", slug: "circle-03", activeMembers: 0 };
  const fixture = harness({}, async () => ok({ circle: newCircle }));
  await fixture.create("  Circle 03  ");
  assert.deepEqual(fixture.calls, [{ url: "/api/ops/circles", method: "POST", body: { name: "Circle 03" } }]);
  const tree = fixture.draw();
  assert.ok(nodes(tree).find((node) => node.props?.id === `roster-${newCircle.id}`));
  assert.equal(fixture.dialog(tree).props.title, newCircle.name);
  assert.equal(nodes(tree).filter((node) => node.props?.id?.startsWith("roster-")).length, 1);
  const creation = nodes(tree).find((node) => node.props?.id === "create-circle");
  assert.equal(creation.props.hidden, true);
  assert.equal(fixture.button("+ Create a Circle").props["aria-expanded"], false);
  assert.equal(nodes(creation).some((node) => node.props?.role === "status"), false, "success remains visible after the form closes");
  assert.ok(nodes(tree).some((node) => node.props?.role === "status" && /Circle 03/.test(text(node))));
  assert.equal(fixture.button(`Activate ${newCircle.name}`).props.disabled, true);
});

test("preview interactions never fetch, refresh, or change rosters, Circle status, or Circle count", async () => {
  const fixture = harness({ initialCircleId: firstCircle.id, preview: true });
  fixture.select(candidate.memberId);
  await fixture.submitAdd();
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  chooseLastSeat(fixture);
  await fixture.click("Confirm removal");
  fixture.click(`Activate ${firstCircle.name}`);
  await fixture.click("Confirm activation");
  await fixture.create("Preview Circle");
  const tree = fixture.draw();
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.refreshes(), 0);
  assert.equal(nodes(tree).filter((node) => node.type === "article").length, 2);
  assert.ok(nodes(tree).some((node) => node.props?.href === `/ops/members/${firstAssignment.memberId}`));
  assert.equal(nodes(tree).some((node) => node.type === "button" && node.props["aria-label"] === `Remove ${candidate.name} from ${firstCircle.name}`), false);
  assert.match(text(tree), /Preview only/);
});

test("all four Shaper and resource preview submissions return before form reads or network calls", async () => {
  let cursor = 0;
  let refreshes = 0;
  let requests = 0;
  const state = [];
  const previewReact = { ...React, useEffect() {}, useState(initial) {
    const index = cursor++;
    if (!(index in state)) state[index] = initial;
    return [state[index], (next) => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
  } };
  const Component = load("src/components/platform/OpsCircleManagementActions.tsx", {
    "@/components/platform/operatorStyles": styles,
    react: previewReact,
    "next/navigation": { useRouter: () => ({ refresh() { refreshes++; } }) },
  }, async () => { requests++; throw new Error("Preview must not request"); }).default;
  const props = { initialCircles: defaults.initialCircles, resources: [], shapers: [], preview: true };
  const draw = () => { cursor = 0; return Component(props); };
  const forms = nodes(draw()).filter((node) => node.type === "form");
  assert.equal(forms.length, 4);
  for (const form of forms) {
    await form.props.onSubmit({ preventDefault() {}, get currentTarget() { throw new Error("Preview must return before reading form data"); } });
    draw();
  }
  assert.equal(requests, 0);
  assert.equal(refreshes, 0);
  assert.strictEqual(state[0], props.initialCircles);
  assert.ok(nodes(draw()).filter((node) => node.props?.notice).every((node) => /Preview only/.test(node.props.notice.text)));
});

const movableAssignment = { ...firstAssignment, accountState: "active", billingState: "active", programState: "onboarding" };
const movedResponse = { transfer: {
  id: "201", previousAssignmentId: movableAssignment.assignmentId, assignedAt: "2026-09-08T12:00:00Z",
  memberId: movableAssignment.memberId, fromCircleId: firstCircle.id, circleId: secondCircle.id,
  fromCircleStatus: "forming", fromBlockId: firstCircle.blockId, fromBlockStatus: "forming",
} };
function moveFixture(overrides = {}, request) {
  return harness({ initialCircleId: firstCircle.id, initialAssignments: [movableAssignment, secondAssignment], ...overrides }, request);
}
function destinationControl(fixture) {
  const control = nodes(fixture.draw()).find((node) => node.type === "select" && node.props["aria-label"] === `New Circle for ${movableAssignment.name}`);
  assert.ok(control, "Move review has a labeled destination selector");
  return control;
}
function chooseLastSeat(fixture, value = "vacant") {
  const control = nodes(fixture.draw()).find(node => node.type === "select" && node.props["aria-label"] === "Last member decision");
  if (control) control.props.onChange({ target: { value } });
}
function selectDestination(fixture, id = secondCircle.id) {
  destinationControl(fixture).props.onChange({ target: { value: id } });
  chooseLastSeat(fixture);
}
function namedCircle(fixture, circle) {
  return nodes(fixture.draw()).find((node) => node.props?.id === `circle-${circle.id}`);
}
function circleRoster(fixture, circle) {
  return nodes(fixture.draw()).find((node) => node.props?.id === `roster-${circle.id}`);
}
function typeCircleName(fixture, value) {
  const input = nodes(fixture.draw()).find((node) => node.type === "input" && node.props["aria-label"] === "Circle name to confirm");
  assert.ok(input);
  input.props.onChange({ target: { value } });
}

test("roster Move requires choosing another Circle, then posts its exact current assignment atomically", async () => {
  let resolve;
  const fixture = moveFixture({}, () => new Promise((done) => { resolve = done; }));
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  assert.deepEqual(fixture.calls, []);
  assert.equal(destinationControl(fixture).props.value, "");
  assert.equal(fixture.button("Confirm move").props.disabled, true);
  assert.match(text(fixture.draw()), /First Member.*Circle 01/s);
  selectDestination(fixture);
  const confirmationButton = fixture.button("Confirm move");
  const moving = confirmationButton.props.onClick();
  await confirmationButton.props.onClick();
  assert.equal(fixture.calls.length, 1, "double clicks before rerender cannot launch two transfers");
  assert.deepEqual(fixture.calls[0], { url: "/api/ops/circle-transfers", method: "POST", body: {
    memberId: movableAssignment.memberId, fromCircleId: firstCircle.id,
    assignmentId: movableAssignment.assignmentId, toCircleId: secondCircle.id, lastSeatChoice: "vacant",
  } });
  resolve(ok(movedResponse));
  await moving;
  assert.match(text(fixture.draw()), /Refreshing the saved Circle roster/);
  fixture.update({ initialCircles: [{ ...firstCircle, activeMembers: 0 }, { ...secondCircle, activeMembers: 2 }], initialAssignments: [
    { ...movableAssignment, assignmentId: "201", circleId: secondCircle.id, assignedAt: movedResponse.transfer.assignedAt }, secondAssignment,
  ] });
  assert.equal(nodes(circleRoster(fixture, firstCircle)).some((node) => node.type === "li" && node.key === "101"), false);
  assert.match(text(namedCircle(fixture, firstCircle)), /0 people · capacity 20/);
  assert.match(text(namedCircle(fixture, secondCircle)), /2 people · capacity 20/);
  assert.match(text(fixture.draw()), /First Member moved from Circle 01 to Circle 02/);
  fixture.open(secondCircle);
  assert.ok(nodes(circleRoster(fixture, secondCircle)).some((node) => node.type === "li" && node.key === "201"));
  assert.ok(nodes(circleRoster(fixture, secondCircle)).some((node) => node.type === "li" && node.key === secondAssignment.assignmentId));
  assert.equal(fixture.refreshes(), 1);
});

test("moving a couple into nineteen people can request review; a blank reason keeps the existing transfer contract", async () => {
  for (const reason of ["", "Move the shared-membership partners together"]) {
    const destination = { ...secondCircle, activeMembers: 19 };
    const fixture = moveFixture({ initialCircles: [firstCircle, destination] }, async () => ok(movedResponse));
    fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
    selectDestination(fixture, destination.id);
    const field = capacityReasonControl(fixture);
    assert.ok(field); assert.equal(field.props.required, false);
    assert.match(text(fixture.draw()), /Shared-membership partners move together\. Both must meet placement requirements/);
    assert.match(text(fixture.draw()), /for moving a couple.*A couple would exceed this Circle’s capacity/);
    field.props.onChange({ target: { value: reason } });
    await fixture.click(reason ? "Request exception" : "Confirm move");
    assert.deepEqual(fixture.calls, [{ url: reason ? "/api/ops/circle-placement-reviews" : "/api/ops/circle-transfers", method: "POST", body: reason
      ? { memberId: movableAssignment.memberId, circleId: destination.id, reason }
      : { memberId: movableAssignment.memberId, fromCircleId: firstCircle.id, assignmentId: movableAssignment.assignmentId, toCircleId: destination.id, lastSeatChoice: "vacant" } }]);
    assert.equal(fixture.refreshes(), 1);
    if (reason) {
      assert.match(text(namedCircle(fixture, destination)), /19 people/);
      assert.ok(nodes(circleRoster(fixture, firstCircle)).some(node => node.type === "li" && node.key === movableAssignment.assignmentId));
    }
  }
});

test("changing a move destination clears the previous couple review reason", () => {
  const thirdCircle = { ...secondCircle, id: "third-circle", name: "Third Circle", activeMembers: 19 };
  const fixture = moveFixture({ initialCircles: [firstCircle, { ...secondCircle, activeMembers: 19 }, thirdCircle] });
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(fixture);
  capacityReasonControl(fixture).props.onChange({ target: { value: "For the original destination only" } });
  selectDestination(fixture, thirdCircle.id);
  assert.equal(capacityReasonControl(fixture).props.value, "");
  assert.equal(fixture.button("Confirm move").props.disabled, false);
  assert.deepEqual(fixture.calls, []);
});

test("the server refresh supplies both partners and exact counts after an atomic move", async () => {
  const source = { ...firstCircle, activeMembers: 2 };
  const partner = { ...movableAssignment, assignmentId: "partner-before", memberId: candidate.memberId, name: "Partner", email: candidate.email };
  const fixture = moveFixture({ initialCircles: [source, secondCircle], initialAssignments: [movableAssignment, partner, secondAssignment] }, async () => ok({ transfer: { ...movedResponse.transfer, fromCircleStatus: "archived" } }));
  fixture.click(`Move ${movableAssignment.name} from ${source.name}`);
  selectDestination(fixture);
  await fixture.click("Confirm move");
  assert.equal(fixture.refreshes(), 1);
  fixture.update({ initialCircles: [{ ...source, activeMembers: 0, status: "archived" }, { ...secondCircle, activeMembers: 3 }], initialAssignments: [
    { ...movableAssignment, assignmentId: movedResponse.transfer.id, circleId: secondCircle.id, assignedAt: movedResponse.transfer.assignedAt },
    { ...partner, assignmentId: "partner-after", circleId: secondCircle.id, assignedAt: movedResponse.transfer.assignedAt }, secondAssignment,
  ] });
  assert.match(text(namedCircle(fixture, source)), /0 people/);
  assert.match(text(namedCircle(fixture, secondCircle)), /3 people/);
  assert.equal(nodes(circleRoster(fixture, source)).some(node => node.type === "li" && ["101", "partner-before"].includes(node.key)), false);
  fixture.open(secondCircle);
  const keys = nodes(circleRoster(fixture, secondCircle)).filter(node => node.type === "li").map(node => node.key);
  assert.ok(keys.includes("201")); assert.ok(keys.includes("partner-after"));
});

test("Move here from an assigned search result preselects the viewed destination, not the person's source", async () => {
  const match = { ...candidate, memberId: movableAssignment.memberId, name: movableAssignment.name,
    email: movableAssignment.email, circleName: firstCircle.name, membershipState: "active" };
  const fixture = moveFixture({ initialCircleId: secondCircle.id, candidates: [match], memberQuery: "First" }, async () => ok(movedResponse));
  fixture.click(`Move ${match.name} to ${secondCircle.name}`);
  assert.equal(destinationControl(fixture).props.value, secondCircle.id);
  assert.match(text(fixture.draw()), /Move First Member from Circle 01/);
  assert.deepEqual(fixture.calls, []);
  chooseLastSeat(fixture);
  await fixture.click("Confirm move");
  assert.deepEqual(fixture.calls[0].body, { memberId: match.memberId, fromCircleId: firstCircle.id, assignmentId: "101", toCircleId: secondCircle.id, lastSeatChoice: "vacant" });
});

test("failed, ambiguous, or mismatched transfer results keep the original roster and review intact", async () => {
  const failures = [
    { ok: false, json: async () => ({ error: "The destination Circle is full. Choose a Circle with an open place." }) },
    ok({}),
    ...[{ id: "101" }, { memberId: candidate.memberId }, { previousAssignmentId: "wrong" },
      { fromCircleId: secondCircle.id }, { circleId: firstCircle.id }, { assignedAt: "bad" },
      { fromCircleStatus: "unknown" }].map((change) => ok({ transfer: { ...movedResponse.transfer, ...change } })),
  ];
  for (const response of failures) {
    const fixture = moveFixture({}, async () => response);
    fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
    selectDestination(fixture);
    await fixture.click("Confirm move");
    assert.ok(nodes(circleRoster(fixture, firstCircle)).some((node) => node.type === "li" && node.key === "101"));
    assert.equal(nodes(circleRoster(fixture, secondCircle)).some((node) => node.type === "li" && node.key === "201"), false);
    assert.ok(nodes(fixture.draw()).some((node) => node.props?.role === "alert"));
    assert.equal(fixture.button("Confirm move").props.disabled, false);
    assert.equal(fixture.refreshes(), 0);
  }
});

test("transfer blockers have direct next steps and no available destination means no request", async () => {
  for (const change of [{ status: "archived" }, { status: "completed" }]) {
    const fixture = moveFixture({ initialCircles: [firstCircle, { ...secondCircle, ...change }] });
    fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
    assert.equal(fixture.button("Confirm move").props.disabled, true);
    assert.match(text(fixture.draw()), /No other Circles have an open place/);
    const createLink = nodes(fixture.draw()).find((node) => node.type === link.default && text(node) === "Create a Circle");
    assert.ok(createLink, "creation is a real link so the surrounding modal guards navigation first");
    assert.equal(createLink.props.href, "/ops/circles#create-circle");
    await fixture.click("Confirm move");
    assert.deepEqual(fixture.calls, []);
    let prevented = false;
    createLink.props.onClick({ button: 0, preventDefault() { prevented = true; } });
    assert.equal(prevented, true, "after the dialog allows this click, use one explicit route replacement");
    assert.equal(nodes(fixture.draw()).find((node) => node.props?.id === "create-circle").props.hidden, false);
    assert.equal(nodes(fixture.draw()).some((node) => node.props?.id?.startsWith("roster-")), false);
    assert.deepEqual(fixture.navigations.at(-1), { href: "/ops/circles#create-circle", options: { scroll: false } });
    assert.deepEqual(fixture.calls, []);
  }
  const inactive = moveFixture({ initialAssignments: [{ ...movableAssignment, billingState: "ended" }, secondAssignment] });
  inactive.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  assert.equal(inactive.button("Confirm move").props.disabled, true);
  assert.ok(nodes(inactive.draw()).some((node) => node.props?.href === `/ops/members/${movableAssignment.memberId}#membership`));
  await inactive.click("Confirm move");
  assert.deepEqual(inactive.calls, []);
});

test("the guarded Create Circle link preserves modified-click navigation without closing this workspace", () => {
  for (const modifiers of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const fixture = moveFixture({ initialCircles: [firstCircle, { ...secondCircle, status: "archived" }] });
    fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
    const createLink = nodes(fixture.draw()).find((node) => node.type === link.default && text(node) === "Create a Circle");
    assert.ok(createLink);
    let prevented = false;
    createLink.props.onClick({ button: 0, ...modifiers, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(nodes(fixture.draw()).find((node) => node.props?.id === "create-circle").props.hidden, true);
    assert.ok(fixture.dialog());
    assert.deepEqual(fixture.navigations, []);
    assert.deepEqual(fixture.calls, []);
  }
});

test("changed assignment or newly closed destination invalidates transfer before submitting", async () => {
  const fixture = moveFixture();
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(fixture);
  fixture.update({ initialAssignments: [{ ...movableAssignment, assignmentId: "202" }, secondAssignment] });
  assert.equal(nodes(fixture.draw()).some((node) => node.type === "button" && text(node) === "Confirm move"), false);
  assert.deepEqual(fixture.calls, []);
  const full = moveFixture();
  full.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(full);
  full.update({ initialCircles: [firstCircle, { ...secondCircle, status: "archived" }] });
  assert.equal(full.button("Confirm move").props.disabled, true);
  await full.click("Confirm move");
  assert.deepEqual(full.calls, []);
});

test("move review separates the empty Circle decision from activation and Foundations completion", () => {
  const fixture = moveFixture({ initialCircles: [{ ...firstCircle, status: "active" }, { ...secondCircle, status: "forming" }] });
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(fixture);
  assert.match(text(fixture.draw()), /Members can enter the room once their placement is revealed/);
  assert.match(text(fixture.draw()), /If this leaves Circle 01 empty/);
  assert.doesNotMatch(text(fixture.draw()), /before they can finish Foundations|Moving the last member archives/);
});

test("cancel and switching viewed Circles clear a move destination without changing membership", () => {
  const fixture = moveFixture();
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(fixture);
  fixture.click("Cancel");
  assert.equal(nodes(fixture.draw()).some((node) => node.type === "button" && text(node) === "Confirm move"), false);
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  assert.equal(destinationControl(fixture).props.value, "");
  fixture.open(secondCircle);
  assert.equal(nodes(fixture.draw()).some((node) => node.type === "button" && text(node) === "Confirm move"), false);
  assert.deepEqual(fixture.calls, []);
});

test("occupied Circles cannot be deleted or archived even if disabled controls are invoked directly", async () => {
  for (const [action, confirm] of [["Delete", "Permanently delete Circle"], ["Archive", "Confirm archive"]]) {
    const fixture = harness({ initialCircleId: firstCircle.id });
    assert.equal(fixture.button(`${action} ${firstCircle.name}`).props.disabled, true);
    fixture.click(`${action} ${firstCircle.name}`);
    typeCircleName(fixture, firstCircle.name);
    assert.equal(fixture.button(confirm).props.disabled, true);
    await fixture.click(confirm);
    assert.deepEqual(fixture.calls, []);
  }
});

test("empty Circle deletion and archive require exact name confirmation and validate the returned outcome", async () => {
  const empty = { ...firstCircle, activeMembers: 0 };
  for (const [action, confirm, method, outcome] of [["Delete", "Permanently delete Circle", "DELETE", "deleted"], ["Archive", "Confirm archive", "PATCH", "archived"]]) {
    const fixture = harness({ initialCircles: [empty], initialAssignments: [], initialCircleId: empty.id }, async () => ok({ circle: { id: empty.id, name: empty.name, outcome } }));
    fixture.click(`${action} ${empty.name}`);
    assert.deepEqual(fixture.calls, []);
    assert.equal(fixture.button(confirm).props.disabled, true);
    typeCircleName(fixture, "Wrong Circle");
    await fixture.click(confirm);
    assert.deepEqual(fixture.calls, []);
    typeCircleName(fixture, empty.name);
    assert.equal(fixture.button(confirm).props.disabled, false);
    await fixture.click(confirm);
    assert.deepEqual(fixture.calls, [{ url: `/api/ops/circles/${empty.id}`, method,
      body: { confirmationName: empty.name, ...(outcome === "archived" ? { action: "archive" } : {}) } }]);
    assert.equal(fixture.refreshes(), 1);
    if (outcome === "deleted") assert.equal(namedCircle(fixture, empty), undefined);
    else assert.ok(namedCircle(fixture, empty));
  }
});

test("failed deletion keeps the exact Circle, shows the blocker, and keeps archive available", async () => {
  const empty = { ...firstCircle, activeMembers: 0 };
  for (const response of [
    { ok: false, json: async () => ({ error: "This Circle has history. Archive it instead." }) },
    ok({ circle: { id: secondCircle.id, name: empty.name, outcome: "deleted" } }),
    ok({ circle: { id: empty.id, name: "Changed name", outcome: "deleted" } }),
    ok({ circle: { id: empty.id, name: empty.name, outcome: "archived" } }),
  ]) {
    const fixture = harness({ initialCircles: [empty], initialAssignments: [], initialCircleId: empty.id }, async () => response);
    fixture.click(`Delete ${empty.name}`);
    typeCircleName(fixture, empty.name);
    await fixture.click("Permanently delete Circle");
    assert.ok(namedCircle(fixture, empty));
    assert.ok(nodes(fixture.draw()).some((node) => node.props?.role === "alert"));
    assert.equal(fixture.button(`Archive ${empty.name}`).props.disabled, false);
    assert.equal(fixture.refreshes(), 0);
  }
});

test("cancelling deletion or switching Circles discards confirmation; a new name must be entered", () => {
  const empty = { ...firstCircle, activeMembers: 0 };
  const fixture = harness({ initialCircles: [empty, secondCircle], initialAssignments: [secondAssignment], initialCircleId: empty.id });
  fixture.click(`Delete ${empty.name}`);
  typeCircleName(fixture, empty.name);
  fixture.click("Cancel");
  assert.equal(nodes(fixture.draw()).some((node) => node.props?.["aria-label"] === "Confirm Circle deletion"), false);
  fixture.click(`Delete ${empty.name}`);
  assert.equal(fixture.button("Permanently delete Circle").props.disabled, true);
  typeCircleName(fixture, empty.name);
  fixture.open(secondCircle);
  assert.equal(nodes(fixture.draw()).some((node) => node.props?.["aria-label"] === "Confirm Circle deletion"), false);
  assert.deepEqual(fixture.calls, []);
});

test("preview transfer, delete and archive never call APIs or change the displayed rosters", async () => {
  const fixture = moveFixture({ preview: true });
  fixture.click(`Move ${movableAssignment.name} from ${firstCircle.name}`);
  selectDestination(fixture);
  await fixture.click("Confirm move");
  assert.ok(nodes(circleRoster(fixture, firstCircle)).some((node) => node.type === "li" && node.key === "101"));
  assert.deepEqual(fixture.calls, []);
  for (const [action, confirm] of [["Delete", "Permanently delete Circle"], ["Archive", "Confirm archive"]]) {
    const empty = { ...firstCircle, activeMembers: 0 };
    const preview = harness({ preview: true, initialCircles: [empty], initialAssignments: [], initialCircleId: empty.id });
    preview.click(`${action} ${empty.name}`);
    typeCircleName(preview, empty.name);
    await preview.click(confirm);
    assert.deepEqual(preview.calls, []);
    assert.equal(preview.refreshes(), 0);
    assert.ok(namedCircle(preview, empty));
    assert.match(text(preview.draw()), /Preview only/);
  }
});

test("retirement offers only valid lifecycle actions and keeps confirmation inside the selected management section", () => {
  for (const status of ["forming", "active", "completed", "archived"]) {
    const circle = { ...firstCircle, activeMembers: 0, status };
    const fixture = harness({ initialCircles: [circle], initialAssignments: [], initialCircleId: circle.id });
    const tree = fixture.draw();
    const buttons = nodes(tree).filter((node) => node.type === "button");
    assert.equal(buttons.some((node) => node.props["aria-label"] === `Delete ${circle.name}`), status === "forming");
    assert.equal(buttons.some((node) => node.props["aria-label"] === `Archive ${circle.name}`), status !== "archived");
    if (status === "archived") {
      assert.match(text(tree), /Archived\. History retained\./);
      continue;
    }
    fixture.click(`Archive ${circle.name}`);
    const updated = fixture.draw();
    const roster = nodes(updated).find((node) => node.props?.id === `roster-${circle.id}`);
    assert.ok(roster, "retirement stays within the selected Circle dialog");
    assert.equal(fixture.dialog(updated).props.title, circle.name);
    assert.equal(nodes(roster).some((node) => node.props?.["aria-label"] === "Confirm Circle archive"), true);
    assert.ok(nodes(updated).some((node) => node.props?.["aria-label"] === "Confirm Circle archive"));
    assert.deepEqual(fixture.calls, []);
  }
});

const adminChoices = {
  foundersCircleId: "ash-circle", initial: "B",
  unplaced: [{ id: candidate.memberId, name: candidate.name }, { id: "77777777-7777-4777-8777-777777777777", name: "Second New Member" }],
  affiliations: [{ id: "88888888-8888-4888-8888-888888888888", name: "Founder One" }],
};
function inputLabel(tree, label) {
  const node = nodes(tree).find(node => node.type === "label" && text(node).trim() === label);
  assert.ok(node, `label ${label} exists`);
  return nodes(node).find(child => child.type === "input");
}
function namedSelect(fixture, label) {
  const node = nodes(fixture.draw()).find(node => node.type === "select" && node.props["aria-label"] === label);
  assert.ok(node, `select ${label} exists`);
  return node;
}

test("bulk selection is exact, guarded while saving, and waits for authoritative roster data", async () => {
  let resolve;
  const fixture = harness({ adminChoices, initialCircleId: firstCircle.id }, () => new Promise(done => { resolve = done; }));
  inputLabel(fixture.draw(), "Select all (2)").props.onChange({ target: { checked: true } });
  assert.equal(inputLabel(fixture.draw(), "Select all (2)").props.checked, true);
  const action = fixture.button(`Assign 2 to ${firstCircle.name}`);
  const pending = action.props.onClick();
  await action.props.onClick();
  assert.equal(fixture.calls.length, 1);
  assert.deepEqual(fixture.calls[0].body, { circleId: firstCircle.id, memberIds: adminChoices.unplaced.map(person => person.id), exceptionReason: "" });
  const checkbox = inputLabel(fixture.draw(), candidate.name);
  assert.ok(checkbox);
  assert.ok(nodes(fixture.draw()).some(node => node.type === "fieldset" && node.props.disabled && nodes(node).some(child => child.type === "input" && child.props.type === "checkbox")));
  resolve(ok({ assignments: adminChoices.unplaced.map((person, index) => ({ id: String(200 + index), memberId: person.id, circleId: firstCircle.id, created: true, assignedAt: "2026-12-08T17:00:00Z" })) }));
  await pending;
  assert.match(text(fixture.draw()), /Refreshing the saved Circle roster/);
  assert.equal(fixture.button(`Manage Circle — ${secondCircle.name}`).props.disabled, true);
  assert.equal(fixture.refreshes(), 1);
  fixture.update({ initialAssignments: [...defaults.initialAssignments], initialCircles: [...defaults.initialCircles] });
  assert.equal(fixture.button(`Manage Circle — ${secondCircle.name}`).props.disabled, false);
  assert.equal(inputLabel(fixture.draw(), "Select all (2)").props.checked, false);
});

test("bulk choices clear when changing Circles and invalid responses never claim successful placement", async () => {
  const fixture = harness({ adminChoices, initialCircleId: firstCircle.id }, async () => ok({ assignments: [] }));
  inputLabel(fixture.draw(), candidate.name).props.onChange({ target: { checked: true } });
  fixture.open(secondCircle);
  assert.equal(inputLabel(fixture.draw(), candidate.name).props.checked, false);
  inputLabel(fixture.draw(), candidate.name).props.onChange({ target: { checked: true } });
  await fixture.click(`Assign 1 to ${secondCircle.name}`);
  assert.match(text(fixture.draw()), /response could not be verified/);
  assert.doesNotMatch(text(fixture.draw()), /Placed the selected members/);
  assert.equal(fixture.refreshes(), 0);
  assert.equal(inputLabel(fixture.draw(), candidate.name).props.checked, true);
});

test("additional founder seats use their own endpoint mode and never move the primary Ash assignment", async () => {
  const founder = { ...firstAssignment, assignmentId: "ash-primary", circleId: adminChoices.foundersCircleId,
    memberId: adminChoices.affiliations[0].id, name: "Founder One", assignmentKind: "primary" };
  const fixture = harness({ adminChoices, initialCircleId: firstCircle.id, initialAssignments: [...defaults.initialAssignments, founder] },
    async () => ok({ seat: { created: true, id: "additional-201" } }));
  assert.match(text(fixture.draw()), /keeps their primary Circle, including Ash, unchanged/);
  namedSelect(fixture, "Additional Circle seat").props.onChange({ target: { value: founder.memberId } });
  await fixture.click(`Add to ${firstCircle.name}`);
  assert.deepEqual(fixture.calls[0].body, { circleId: firstCircle.id, memberId: founder.memberId, kind: "affiliation", exceptionReason: "" });
  const additional = { ...founder, assignmentId: "additional-201", circleId: firstCircle.id, assignmentKind: "affiliation" };
  fixture.update({ initialAssignments: [...defaults.initialAssignments, founder, additional], initialCircles: [{ ...firstCircle, activeMembers: 2 }, secondCircle] });
  assert.equal(fixture.button(`Move ${founder.name} from ${firstCircle.name}`).props.disabled, true);
  assert.match(text(circleRoster(fixture, firstCircle)), /Additional Circle/);
  assert.equal(fixture.button(`Remove ${founder.name} from ${firstCircle.name}`).props.disabled, false);
});

test("last-member removal requires an explicit decision and replacement must name an eligible person", async () => {
  const fixture = harness({ adminChoices, initialCircleId: firstCircle.id }, async () => ok({ assignment: {
    circleId: firstCircle.id, circleStatus: "forming", blockId: firstCircle.blockId, blockStatus: "forming",
  } }));
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  assert.equal(fixture.button("Confirm removal").props.disabled, true);
  await fixture.click("Confirm removal");
  assert.equal(fixture.calls.length, 0);
  chooseLastSeat(fixture, "replace");
  assert.equal(fixture.button("Confirm removal").props.disabled, true);
  namedSelect(fixture, "Replacement founder or admin").props.onChange({ target: { value: "forged-person" } });
  await fixture.click("Confirm removal");
  assert.equal(fixture.calls.length, 0);
  namedSelect(fixture, "Replacement founder or admin").props.onChange({ target: { value: adminChoices.affiliations[0].id } });
  assert.equal(fixture.button("Confirm removal").props.disabled, false);
  await fixture.click("Confirm removal");
  assert.deepEqual(fixture.calls[0].body, { memberId: firstAssignment.memberId, circleId: firstCircle.id,
    assignmentId: firstAssignment.assignmentId, lastSeatChoice: "replace", replacementMemberId: adminChoices.affiliations[0].id });
  assert.match(text(fixture.draw()), /Refreshing the saved Circle roster/);
});

test("last-seat replacement state clears on a different confirmation and archive sends no old replacement", async () => {
  const fixture = harness({ adminChoices, initialCircleId: firstCircle.id }, async () => ok({ assignment: {
    circleId: firstCircle.id, circleStatus: "archived", blockId: firstCircle.blockId, blockStatus: "forming",
  } }));
  fixture.click(`Remove ${firstAssignment.name} from ${firstCircle.name}`);
  chooseLastSeat(fixture, "replace");
  namedSelect(fixture, "Replacement founder or admin").props.onChange({ target: { value: adminChoices.affiliations[0].id } });
  chooseLastSeat(fixture, "archive");
  await fixture.click("Confirm removal");
  assert.equal(fixture.calls[0].body.lastSeatChoice, "archive");
  assert.equal(Object.hasOwn(fixture.calls[0].body, "replacementMemberId"), false);
});

test("vacant Circles remain browsable and the next initial updates from authoritative naming choices", async () => {
  const vacant = { ...secondCircle, status: "vacant", activeMembers: 0 };
  const fixture = harness({ adminChoices, initialCircles: [firstCircle, vacant] });
  assert.ok(namedCircle(fixture, vacant));
  assert.match(text(fixture.draw()), /next Circle starts with B/);
  await fixture.create("Cedar");
  assert.equal(fixture.calls.length, 0);
  assert.match(text(fixture.draw()), /must start with B/);
  fixture.update({ adminChoices: { ...adminChoices, initial: "A" } });
  assert.match(text(fixture.draw()), /next Circle starts with A/);
});
