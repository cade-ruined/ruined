import assert from "node:assert/strict";
import test from "node:test";
import { badgeUIFixture, nodes, text } from "./helpers/member-badge-ui-fixture.mjs";
const award = { key: "early-supporter", label: "I Was Here", description: "Joined the waitlist, then activated a Founders or Originals membership.", earnedAt: "2026-09-28T23:30:00-07:00" };
const fixture = (initial = {}) => badgeUIFixture({ badges: [award], ...initial });

test("members without awards have no badge row or locked placeholders", () => {
  const ui = fixture({ badges: [] });
  assert.equal(ui.draw(), null);
  assert.equal(ui.dialog.opens, 0);
  assert.equal(ui.document.activeElement, ui.original);
});

test("public profile badges expose readable names and load the existing artwork immediately", () => {
  const ui = fixture({ presentation: "profile" });
  const tree = ui.draw(), button = ui.button("I Was Here badge. View details");
  assert.equal(text(button), "I Was Here");
  const image = nodes(button).find(node => node.type === "img");
  assert.equal(image.props.src, "/membership/badges/i-was-here-red-dashes-v2.png");
  assert.equal(image.props.loading, "eager");
  assert.equal(image.props.alt, "");
  assert.equal(nodes(tree).find(node => node.type === "ul").props["aria-label"], "Earned badges");
  assert.equal(ui.requests.length, 0, "Viewing an award does not fetch or reconcile member data");
  ui.unmount();
});

test("manually awarded Foundations 2 and 3 badges show their own artwork, honest reason and original downloads", () => {
  for (const number of [2, 3]) {
    const badge = {
      key: `foundations-${number}`, label: `F${number} Badge`,
      description: `Awarded by Ruined for Foundations ${number}.`, earnedAt: "2026-11-30T18:00:00Z",
    };
    const ui = fixture({ badges: [badge], presentation: "profile" });
    const trigger = `${badge.label} badge. View details`;
    const artwork = `/membership/badges/foundations-f${number}-v2.png`;
    assert.equal(nodes(ui.button(trigger)).find(node => node.type === "img").props.src, artwork);
    const tree = ui.click(trigger);
    const dialog = nodes(tree).find(node => node.type === "dialog");
    assert.equal(text(nodes(tree).find(node => node.props.id === dialog.props["aria-describedby"])), badge.description);
    assert.doesNotMatch(text(tree), /completed|finished|attended/i);
    const download = nodes(tree).find(node => node.type === "a" && node.props.download);
    assert.equal(download.props.href, artwork);
    assert.equal(download.props.download, `ruined-foundations-f${number}-badge.png`);
    assert.equal(ui.requests.length, 0, "Viewing a manual award does not create completion evidence");
    ui.unmount();
  }
});

test("badge details open inside their profile modal and Escape returns focus without closing the profile", () => {
  const ui = badgeUIFixture({ badges: [award], presentation: "profile" }, { ancestorDialog: true });
  const tree = ui.click("I Was Here badge. View details");
  assert.equal(ui.dialog.open, true);
  assert.equal(ui.otherDialog.open, true);
  assert.equal(ui.document.activeElement.name, "Close badge details");
  let prevented = false;
  nodes(tree).find(node => node.type === "dialog").props.onCancel({ preventDefault() { prevented = true; } });
  ui.draw();
  assert.equal(prevented, true);
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.otherDialog.open, true, "The containing profile retains its native modal and scroll lock");
  assert.equal(ui.document.activeElement, ui.buttons.get("I Was Here badge. View details"));
  assert.equal(ui.document.body.style.overflow, "scroll", "Nested details never replace another dialog's inline scroll ownership");
  ui.unmount();
});

test("only the containing profile modal is allowed while an unrelated modal still suspends badge details", () => {
  const ui = badgeUIFixture({ badges: [award] }, { ancestorDialog: true });
  ui.click("I Was Here badge. View details");
  ui.setCompetingDialog(true);
  assert.equal(ui.dialog.open, false);
  ui.setCompetingDialog(false);
  assert.equal(ui.dialog.open, true);
  ui.click("Close badge details");
  ui.unmount();
  const unrelated = badgeUIFixture({ badges: [award] }, { otherDialog: true });
  unrelated.otherDialog.profileDialog = true;
  unrelated.click("I Was Here badge. View details");
  assert.equal(unrelated.dialog.open, false, "A profile dialog elsewhere cannot authorize an unrelated badge dialog");
  unrelated.unmount();
});

const sampleBadges = Array.from({ length: 6 }, (_, index) => ({
  key: `sample-${index}`, label: `Sample ${index + 1}`, description: `Earned sample ${index + 1} through an example event.`,
  earnedAt: `2026-09-${String(index + 1).padStart(2, "0")}T12:00:00Z`, stamp: String(index + 1).padStart(2, "0"),
}));
const badgeButtons = tree => nodes(tree).filter(node => node.type === "button" && node.props["aria-haspopup"] === "dialog");
const activeBadge = ui => badgeButtons(ui.draw()).find(node => node.props["data-active"]);
const focusTarget = ui => badgeButtons(ui.draw()).find(node => node.props.tabIndex === 0);
function key(ui, index, key) {
  let prevented = false;
  badgeButtons(ui.draw())[index].props.onKeyDown({ key, preventDefault() { prevented = true; } });
  ui.draw(); return prevented;
}
function scroll(ui, position) {
  ui.elements.get("row").scrollLeft = position;
  nodes(ui.draw()).find(node => node.type === "ul").props.onScroll();
  ui.draw();
}

test("the dock only enlarges a hovered stamp and returns every stamp to normal on pointer exit", () => {
  const ui = fixture({ badges: sampleBadges });
  let buttons = badgeButtons(ui.draw());
  assert.deepEqual(buttons.map(node => text(node)), ["01", "02", "03", "04", "05", "06"]);
  assert.deepEqual(buttons.map(node => node.props.tabIndex), [0, -1, -1, -1, -1, -1]);
  assert.equal(activeBadge(ui), undefined, "An idle dock does not leave the first stamp enlarged");
  assert.equal(buttons.some(node => node.props["data-neighbor"]), false);
  buttons[2].props.onPointerEnter({ pointerType: "touch" });
  assert.equal(activeBadge(ui), undefined, "A touch gesture must not leave a hover enlargement behind");
  buttons[2].props.onPointerEnter({ pointerType: "mouse" });
  buttons = badgeButtons(ui.draw());
  assert.equal(activeBadge(ui).props["aria-label"], "Sample 3 badge. View details");
  assert.deepEqual(buttons.map(node => node.props.tabIndex), [-1, -1, 0, -1, -1, -1]);
  assert.equal(buttons[1].props["data-neighbor"], true);
  assert.equal(buttons[3].props["data-neighbor"], true);
  buttons[2].props.onFocus();
  buttons[2].props.onPointerLeave();
  buttons = badgeButtons(ui.draw());
  assert.equal(activeBadge(ui), undefined, "Retained button focus must not hold the hover enlargement");
  assert.equal(buttons.some(node => node.props["data-neighbor"]), false, "Adjacent stamps also return to normal");
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 3 badge. View details", "Pointer exit preserves the keyboard entry point");
  buttons[4].props.onFocus();
  assert.equal(activeBadge(ui), undefined, "Keyboard focus uses the visible focus outline without a sticky hover state");
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 5 badge. View details");
  assert.equal(ui.dialog.opens, 0);
  ui.unmount();
});

test("leaving or cancelling the whole dock clears hover even if an individual exit is missed", () => {
  for (const event of ["onPointerLeave", "onPointerCancel"]) {
    const ui = fixture({ badges: sampleBadges });
    badgeButtons(ui.draw())[1].props.onPointerEnter({ pointerType: "pen" });
    assert.ok(activeBadge(ui));
    nodes(ui.draw()).find(node => node.type === "ul").props[event]();
    assert.equal(activeBadge(ui), undefined);
    assert.equal(badgeButtons(ui.draw()).some(node => node.props["data-neighbor"]), false);
    ui.unmount();
  }
});

test("keyboard arrows, Home and End move the roving focus and reveal icons without opening details", () => {
  const ui = fixture({ badges: sampleBadges }), row = ui.layout();
  assert.equal(key(ui, 0, "ArrowRight"), true);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 2 badge. View details");
  assert.equal(ui.document.activeElement, ui.buttons.get("Sample 2 badge. View details"));
  assert.deepEqual(ui.document.activeElement.focusOptions, { preventScroll: true });
  assert.equal(key(ui, 1, "End"), true);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 6 badge. View details");
  assert.ok(row.scrollLeft > 0, "An offscreen keyboard target is revealed in the dock");
  scroll(ui, 60);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 6 badge. View details", "The scroll caused by keyboard movement must not replace keyboard selection");
  assert.equal(key(ui, 5, "Home"), true);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 1 badge. View details");
  assert.equal(key(ui, 0, "ArrowLeft"), true);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 1 badge. View details", "Arrow keys stop at the dock boundary");
  assert.equal(key(ui, 0, "Tab"), false, "Tab retains normal page navigation");
  assert.equal(key(ui, 0, "Enter"), false, "Native button Enter activates the detail dialog");
  assert.equal(ui.dialog.opens, 0);
  ui.unmount();
});

test("native scrolling selects the nearest center badge and reaches both end badges", () => {
  const ui = fixture({ badges: sampleBadges }), row = ui.layout();
  scroll(ui, 40);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 3 badge. View details");
  scroll(ui, row.scrollWidth - row.clientWidth);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 6 badge. View details");
  scroll(ui, 0);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 1 badge. View details");
  key(ui, 0, "ArrowRight");
  nodes(ui.draw()).find(node => node.type === "ul").props.onPointerDown();
  scroll(ui, 90);
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 4 badge. View details", "A new touch gesture restores selection from scrolling");
  assert.equal(ui.dialog.opens, 0);
  ui.unmount();
});

test("wheel gestures move only an overflowing dock and release page scrolling at its boundaries", () => {
  const ui = fixture({ badges: sampleBadges }), row = ui.layout();
  function wheel(change = {}) {
    let prevented = false;
    row.dispatch("wheel", { deltaX: 0, deltaY: 48, deltaMode: 0, cancelable: true, ...change, preventDefault() { prevented = true; } });
    return prevented;
  }
  assert.equal(wheel({ deltaY: -48 }), false);
  assert.equal(row.scrollLeft, 0);
  assert.equal(wheel(), true); assert.equal(row.scrollLeft, 48);
  assert.equal(wheel({ deltaY: 2, deltaMode: 1 }), true); assert.equal(row.scrollLeft, 80);
  assert.equal(wheel({ deltaX: -60, deltaY: 1 }), true); assert.equal(row.scrollLeft, 20);
  assert.equal(wheel({ deltaY: 1, deltaMode: 2 }), true); assert.equal(row.scrollLeft, row.scrollWidth - row.clientWidth);
  assert.equal(wheel(), false);
  row.scrollLeft = 60;
  for (const change of [{ ctrlKey: true }, { metaKey: true }, { cancelable: false }, { deltaY: 0 }]) {
    assert.equal(wheel(change), false); assert.equal(row.scrollLeft, 60);
  }
  row.scrollWidth = row.clientWidth;
  assert.equal(wheel(), false, "The one-badge or fully visible dock never traps page scrolling");
  ui.unmount();
  assert.equal(row.listeners.get("wheel").size, 0, "The native listener is removed on unmount");
});

test("clicking any dock stamp opens that badge's name, earning reason and date, with focus returned to that stamp", () => {
  const ui = fixture({ badges: sampleBadges });
  badgeButtons(ui.draw())[3].props.onPointerEnter({ pointerType: "mouse" });
  assert.ok(activeBadge(ui));
  const tree = ui.click("Sample 4 badge. View details"), dialog = nodes(tree).find(node => node.type === "dialog");
  assert.equal(activeBadge(ui), undefined, "Opening details clears the underlying hover state");
  assert.equal(text(nodes(tree).find(node => node.props.id === dialog.props["aria-labelledby"])), "Sample 4");
  assert.equal(text(nodes(tree).find(node => node.props.id === dialog.props["aria-describedby"])), sampleBadges[3].description);
  assert.equal(text(nodes(tree).find(node => node.type === "time")), "Sep 4, 2026");
  ui.click("Close badge details"); ui.flushFrames();
  assert.equal(ui.document.activeElement, ui.buttons.get("Sample 4 badge. View details"));
  assert.equal(focusTarget(ui).props["aria-label"], "Sample 4 badge. View details");
  assert.equal(activeBadge(ui), undefined, "Restoring focus after the dialog closes must not enlarge the badge");
  ui.unmount();
});

test("removing the active stamp leaves exactly one keyboard entry point among the remaining awards", () => {
  const ui = fixture({ badges: sampleBadges });
  badgeButtons(ui.draw())[3].props.onFocus();
  const buttons = badgeButtons(ui.draw({ badges: sampleBadges.slice(0, 2) }));
  assert.deepEqual(buttons.map(node => node.props.tabIndex), [0, -1]);
  assert.equal(activeBadge(ui), undefined);
  ui.unmount();
});

test("a compact earned badge opens an accessible native detail modal with its UTC award date", () => {
  const ui = fixture();
  const trigger = ui.button("I Was Here badge. View details");
  assert.equal(trigger.props["aria-haspopup"], "dialog");
  assert.equal(trigger.props.type, "button");
  assert.equal(ui.dialog.opens, 0);
  const tree = ui.click("I Was Here badge. View details");
  const dialog = nodes(tree).find(node => node.type === "dialog");
  assert.equal(ui.dialog.opens, 1, "Native showModal traps focus and makes the rest of the page inert");
  assert.equal(ui.document.body.style.overflow, "scroll", "CSS locks the open modal without replacing another owner's inline scroll state");
  assert.equal(ui.document.activeElement.name, "Close badge details");
  assert.equal(dialog.props.id, trigger.props["aria-controls"]);
  assert.equal(text(nodes(tree).find(node => node.props.id === dialog.props["aria-labelledby"])), award.label);
  assert.equal(text(nodes(tree).find(node => node.props.id === dialog.props["aria-describedby"])), award.description);
  assert.equal(text(nodes(tree).find(node => node.type === "time")), "Sep 29, 2026");
  assert.equal(nodes(tree).find(node => node.type === "time").props.dateTime, award.earnedAt);
  assert.doesNotMatch(text(tree), /no payment was taken/);
  ui.draw(); assert.equal(ui.dialog.opens, 1, "A parent render does not steal focus or reopen details");
  ui.unmount();
});

test("an earned badge downloads its original transparent PNG through a named native link", () => {
  const ui = fixture();
  assert.equal(nodes(ui.draw()).some(node => node.type === "a" && node.props.download), false);
  const tree = ui.click("I Was Here badge. View details");
  const downloads = nodes(tree).filter(node => node.type === "a" && node.props.download);
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].props.href, "/membership/badges/i-was-here-red-dashes-v2.png");
  assert.equal(downloads[0].props.download, "ruined-i-was-here-badge.png");
  assert.equal(downloads[0].props["aria-label"], "Save I Was Here badge as a transparent PNG");
  assert.equal(text(downloads[0]), "Save badge");
  assert.ok(nodes(tree).some(node => node.props.role === "img" && node.props["aria-label"] === "Ruined"));
  ui.unmount();
});

test("placeholder badge details do not retain another badge's artwork download", () => {
  const ui = fixture({ badges: [award, ...sampleBadges] });
  ui.click("I Was Here badge. View details");
  ui.click("Close badge details");
  const tree = ui.click("Sample 1 badge. View details");
  assert.equal(nodes(tree).some(node => node.type === "a" && node.props.download), false);
  assert.doesNotMatch(text(tree), /Save badge/);
  ui.unmount();
});

test("Escape and Close restore focus to the badge and restore prior page scrolling", () => {
  for (const method of ["escape", "close"]) {
    const ui = fixture();
    const tree = ui.click("I Was Here badge. View details");
    if (method === "escape") {
      let prevented = false;
      nodes(tree).find(node => node.type === "dialog").props.onCancel({ preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      ui.draw();
    } else ui.click("Close badge details");
    ui.flushFrames();
    assert.equal(ui.dialog.closes, 1);
    assert.equal(ui.document.body.style.overflow, "scroll");
    assert.equal(ui.document.activeElement, ui.buttons.get("I Was Here badge. View details"));
    assert.deepEqual(ui.document.activeElement.focusOptions, { preventScroll: true });
  }
});

test("removing an award closes its detail modal and restores page scrolling", () => {
  const ui = fixture();
  ui.click("I Was Here badge. View details");
  assert.equal(ui.draw({ badges: [] }), null);
  assert.equal(ui.dialog.closes, 1);
  assert.equal(ui.document.body.style.overflow, "scroll");
});
