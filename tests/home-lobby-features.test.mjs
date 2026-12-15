import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { parseFragment } from "parse5";
import ts from "typescript";
import * as productColors from "../src/lib/store/product-colors.ts";
import { RANCH_PRODUCT_IDS } from "../src/lib/store/ranch-catalog.js";
import { resolvePublicEventDate } from "../src/lib/events/public-event-date.ts";

const indexSource = await readFile(new URL("../src/components/sequence/JourneyIndexes.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(indexSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
function load() {
  const dependencies = {
    react: React, "react/jsx-runtime": jsxRuntime,
    "@/lib/store/product-colors": productColors,
    "@/components/store/ProductPrice": { default: ({ product, variant }) => React.createElement("span", null, variant?.price ?? product.price), StoreSaleNotice: () => null },
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/image": { default: ({ src, alt, className }) => React.createElement("img", { src, alt, className }) },
    "./JourneyQuickBuy": { default: ({ product }) => React.createElement("button", { "data-buy": product.id }, "Buy") },
    "@/data/navigation": { EXPLORE_ROOMS: [{ hash: "#store", sceneIndex: 1 }] },
    "@/lib/store/catalog": { catalogNotice: () => ({}) },
  };
  const output = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => {
    assert.ok(Object.hasOwn(dependencies, name), "Unexpected dependency: " + name);
    return dependencies[name];
  }, output, output.exports);
  return output.exports;
}
const { JourneyLobbyIndex, JourneyStoreIndex, JourneyEventsIndex } = load();
// Change price and month from the campaign preview to catch stale terms after publication.
const dawson = {
  id: "dawson-jacket", name: "Dawson Jacket", shopifyProductGid: "gid://shopify/Product/15596325962049",
  price: "$205", expectedShipDate: "2027-05-31", available: true,
  options: [{ name: "Size", values: ["XS", "S"] }],
  variants: ["XS", "S"].map((size, i) => ({
    id: "gid://shopify/ProductVariant/" + (i + 1), available: i === 1, selectedOptions: [{ name: "Size", value: size }],
    price: "$205", priceAmount: "205.00", currencyCode: "USD",
  })),
};
const ranch = RANCH_PRODUCT_IDS.map((shopifyProductGid, i) => ({
  ...dawson, shopifyProductGid, id: "ranch-" + i, name: "Ruined Ranch", price: "$64",
  image: { url: "/ranch-" + i + ".webp", alt: "Ranch" },
}));
function nodes(node) { return [node, ...(node.childNodes ?? []).flatMap(nodes)]; }
function attr(node, name) { return node.attrs?.find((entry) => entry.name === name)?.value; }
function text(node) { return node.nodeName === "#text" ? node.value : (node.childNodes ?? []).map(text).join(""); }
function render(Component, products) {
  const fragment = parseFragment(renderToStaticMarkup(React.createElement(Component, { products })));
  const all = nodes(fragment);
  const links = all.filter((node) => node.tagName === "a").map((node) => attr(node, "href"));
  const buys = all.map((node) => attr(node, "data-buy")).filter(Boolean);
  return { all, links, buys, copy: text(fragment) };
}

test("the lobby opens a single Dawson preview while the product is unpublished", () => {
  const lookalike = { ...dawson, shopifyProductGid: "gid://shopify/Product/1" };
  for (const products of [[], ranch, [lookalike, ...ranch]]) {
    const { all, links, copy } = render(JourneyLobbyIndex, products);
    assert.deepEqual(links, ["#store"]);
    assert.match(copy, /Dawson Jacket/i);
    assert.match(copy, /\$\s*199/);
    assert.match(copy, /View jacket/i);
    assert.doesNotMatch(copy, /New arrivals|Ruined Ranch|Meet the Cast|Explore memberships|BYOB|Register now|\$205/);
    assert.equal(all.filter((node) => attr(node, "data-journey-lobby-index") !== undefined).length, 1);
    assert.ok(all.some((node) => node.tagName === "img" && attr(node, "src").startsWith("/")));
    assert.ok(!all.some((node) => ["button", "video", "select"].includes(node.tagName) || attr(node, "data-home-marquee") !== undefined));
  }
});

test("Dawson is the only featured item in both scenes, with its live price and current Shopify handle", () => {
  for (const id of [dawson.id, "the-dawson"]) {
    const products = Object.freeze([ranch[0], { ...dawson, id }, ...ranch.slice(1)]);
    const lobby = render(JourneyLobbyIndex, products);
    assert.deepEqual(lobby.links, ["/store/" + id]);
    assert.match(lobby.copy, /Preorder/i);
    assert.match(lobby.copy, /May/);
    assert.match(lobby.copy, /\$205/);
    assert.doesNotMatch(lobby.copy, /199|April|Ranch|Sold out/);
    const store = render(JourneyStoreIndex, products);
    assert.ok(store.links.includes("/store"), "Visitors can still reach the entire catalog");
    assert.ok(store.links.includes("/store/" + id));
    for (const scene of [lobby, store]) {
      assert.ok(scene.all.some((node) => attr(node, "data-product-handle") === id), "Quick view can restore focus to the product");
    }
    assert.deepEqual(store.buys, [id]);
    assert.deepEqual(store.all.map((node) => attr(node, "data-journey-product-card")).filter(Boolean), [id]);
    assert.match(store.copy, /Preorder.*Pay in full.*May/);
    assert.match(store.copy, /preorder minimum.*full refund/i);
    assert.match(store.copy, /Thank you for supporting our small business/i);
    assert.doesNotMatch(store.copy, /2027-05-31|April|Ranch/);
  }
});

test("when every size is sold out the feature stops offering a preorder", () => {
  const soldOut = { ...dawson, available: false, variants: dawson.variants.map((variant) => ({ ...variant, available: false })) };
  const lobby = render(JourneyLobbyIndex, [soldOut, ...ranch]);
  assert.match(lobby.copy, /Sold out/i);
  assert.doesNotMatch(lobby.copy, /Preorder/i);
  assert.doesNotMatch(render(JourneyStoreIndex, [soldOut, ...ranch]).copy, /Pay in full|preorder minimum|Est\. ship/i);
});

test("removing the ship date ends the preorder language for available stock", () => {
  const regular = { ...dawson, expectedShipDate: undefined };
  const lobby = render(JourneyLobbyIndex, [regular]);
  assert.deepEqual(lobby.links, ["/store/dawson-jacket"]);
  assert.doesNotMatch(lobby.copy, /Preorder|April|May/i);
});

function gathering(number, month, status) {
  const id = `byob-${String(number).padStart(2, "0")}`;
  return {
    id, title: `BYOB Nº ${String(number).padStart(2, "0")}`, status,
    dateTime: `2026-${String(month).padStart(2, "0")}-13T07:00:00.000Z`,
    date: `13 ${["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][month]} 2026`,
    dateOnly: status === "Upcoming", image: `/${id}.webp`,
  };
}
const completedByob = [gathering(1, 8, "Ended"), gathering(2, 9, "Ended"), gathering(3, 10, "Ended")];
const novemberByob = {
  ...gathering(4, 11, "Upcoming"), date: "14 November 2026", dateTime: "2026-11-14T16:00:00.000Z",
  time: "9:00 AM MST", dateOnly: undefined,
};
function renderEventCards(eventData) {
  const fragment = parseFragment(renderToStaticMarkup(React.createElement(JourneyEventsIndex, { events: eventData })));
  return { all: nodes(fragment), cards: nodes(fragment).filter(node => attr(node, "data-journey-event-card") !== undefined) };
}

test("the homepage features November before October and September recaps without mutating a four-date feed", () => {
  for (const feed of [[...completedByob, novemberByob], [completedByob[1], novemberByob, completedByob[0], completedByob[2]]]) {
    const unchanged = structuredClone(feed);
    Object.freeze(feed);
    const { cards } = renderEventCards(feed);
    assert.deepEqual(cards.map(card => attr(card, "href")), ["/community#byob-04", "/community#byob-03", "/community#byob-02"]);
    assert.match(text(cards[0]), /Next gathering.*BYOB Nº 04.*14 November 2026.*9:00 AM MST/);
    assert.match(text(cards[1]), /Archive.*BYOB Nº 03/);
    assert.match(text(cards[2]), /Archive.*BYOB Nº 02/);
    assert.doesNotMatch(cards.map(text).join(" "), /Available|Register|BYOB Nº 01/);
    assert.equal(attr(cards[0], "data-event-dimmed"), undefined);
    assert.equal(attr(cards[1], "data-event-dimmed"), "true");
    assert.equal(attr(nodes(cards[0]).find(node => node.tagName === "time"), "datetime"), "2026-11-14T16:00:00.000Z");
    assert.deepEqual(feed, unchanged);
  }
});

test("current and upcoming gatherings stay chronological ahead of recent archives in larger feeds", () => {
  const december = gathering(5, 12, "Upcoming");
  const ongoing = { ...gathering(6, 10, "Ongoing"), dateTime: "2026-10-15T14:00:00.000Z" };
  const futureFirst = [december, completedByob[0], novemberByob, completedByob[2], completedByob[1]];
  assert.deepEqual(renderEventCards(futureFirst).cards.map(card => attr(card, "href")), [
    "/community#byob-04", "/community#byob-05", "/community#byob-03",
  ]);
  const current = renderEventCards([...futureFirst, ongoing]).cards;
  assert.deepEqual(current.map(card => attr(card, "href")), ["/community#byob-06", "/community#byob-04", "/community#byob-05"]);
  assert.match(text(current[0]), /Happening now/);
});

test("an archive-only homepage keeps its newest three recaps and never labels one as available", () => {
  const oldest = gathering(0, 7, "Ended");
  const { cards } = renderEventCards([completedByob[1], oldest, completedByob[2], completedByob[0]]);
  assert.deepEqual(cards.map(card => attr(card, "href")), ["/community#byob-03", "/community#byob-02", "/community#byob-01"]);
  assert.ok(cards.every(card => text(card).startsWith("Archive")));
  assert.doesNotMatch(cards.map(text).join(" "), /Available|Next gathering|Register/);
  assert.equal(renderEventCards([]).cards.length, 0);
});

test("expired feed entries become archive cards with no registration prompt", () => {
  const stale = { ...novemberByob, timezone: "America/Denver", location: "Details to come", summary: "Bring Your Own (Bell or bodyweight)." };
  const feed = [...completedByob.map(item => ({ ...item, timezone: "America/Denver", location: "", time: "", summary: "" })), stale]
    .map(item => resolvePublicEventDate(item, new Date("2026-11-17T18:00:00Z")));
  const { cards } = renderEventCards(feed);
  assert.deepEqual(cards.map(card => attr(card, "href")), ["/community#byob-04", "/community#byob-03", "/community#byob-02"]);
  assert.ok(cards.every(card => text(card).startsWith("Archive")));
  assert.doesNotMatch(cards.map(text).join(" "), /Save the date|Register now|Next gathering/);
});

test("event cards retain the full-width feature and archive pair through mobile landscape widths", () => {
  const { all, cards } = renderEventCards([...completedByob, novemberByob]);
  const grid = all.find(node => attr(node, "data-journey-event-grid") !== undefined);
  const gridClasses = (attr(grid, "class") ?? "").split(/\s+/);
  assert.ok(gridClasses.includes("grid-cols-2"));
  assert.ok(gridClasses.includes("min-[1025px]:grid-cols-3"));
  assert.ok(!gridClasses.includes("sm:grid-cols-3"), "landscape phones must keep the two-row layout");
  assert.equal(attr(grid, "style"), undefined, "an inline column count must not override the mobile layout");
  assert.ok((attr(cards[0], "class") ?? "").includes("max-[1025px]:col-span-2"));
  assert.ok((attr(cards[0], "class") ?? "").includes("max-[1025px]:aspect-[16/9]"));
  for (const card of cards.slice(1)) assert.ok((attr(card, "class") ?? "").includes("max-[1025px]:aspect-[4/3]"));
  for (const card of cards) {
    const title = nodes(card).find(node => node.tagName === "strong");
    assert.ok((attr(title, "class") ?? "").split(/\s+/).includes("text-base"));
    assert.equal(card.tagName, "a", "native links preserve tapping, keyboard use and open-in-new-tab");
  }
  const allEvents = all.find(node => node.tagName === "a" && attr(node, "href") === "/community");
  assert.ok((attr(allEvents, "class") ?? "").split(/\s+/).includes("min-h-11"));
});
