import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { parseFragment } from "parse5";
import ts from "typescript";
import * as productColors from "../src/lib/store/product-colors.ts";

const compiled = new Map();
function load(path, dependencies, environment = {}) {
  dependencies = { "@/lib/analytics/storefront": { trackStoreEvent: () => false }, "@/lib/marketing/consent": { MARKETING_CONSENT_EVENT: "consent" }, "@/lib/marketing/meta": { trackMetaAddToCart: () => assert.fail("Rendering must not record a cart event") }, ...dependencies };
  if (!compiled.has(path)) {
    compiled.set(path, ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText);
  }
  const output = { exports: {} };
  new Function("require", "module", "exports", "window", compiled.get(path))((name) => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, output, output.exports, environment.window);
  return output.exports;
}

function elements(element) {
  if (!React.isValidElement(element)) return [];
  return [element, ...React.Children.toArray(element.props.children).flatMap(elements)];
}

function content(element) {
  if (typeof element === "string" || typeof element === "number") return String(element);
  return React.isValidElement(element) ? React.Children.toArray(element.props.children).map(content).join("") : "";
}

function variant(id, color, size, available = true, priceAmount = "64.00") {
  return {
    id: `gid://shopify/ProductVariant/${id}`,
    title: `${color} / ${size}`,
    available,
    image: { url: `/script-hoodie-${color.toLowerCase()}.png`, alt: `${color} Script Hoodie` },
    selectedOptions: [{ name: "Color", value: color }, { name: "Size", value: size }],
    price: `$${Number(priceAmount)}`,
    priceAmount,
    currencyCode: "USD",
  };
}

const product = {
  id: "script-hoodie",
  name: "Script Hoodie",
  code: "RU—009",
  price: "$64",
  image: { url: "/script-hoodie-black.png", alt: "Black Script Hoodie" },
  expectedShipDate: "2026-10-01",
  options: [{ name: "Color", values: ["Black", "Blue", "Grey"] }, { name: "Size", values: ["S", "M", "L"] }],
  variants: [
    variant(101, "Black", "S"),
    variant(102, "Black", "M", false),
    variant(103, "Black", "L"),
    variant(104, "Blue", "S", false),
    variant(105, "Blue", "M", true, "68.00"),
    variant(106, "Grey", "S", false),
  ],
};

function fixture(item = product, add = () => 1, props = {}) {
  const slots = [];
  let cursor = 0;
  const calls = [];
  const tracked = [];
  const hooks = {
    ...React,
    useCallback: callback => callback,
    useEffect() {},
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
  };
  const Component = load("src/components/sequence/JourneyQuickBuy.tsx", {
    "@/lib/marketing/meta": { trackMetaAddToCart: (item, selected, quantity) => tracked.push({ item, selected, quantity }) },
    "@/lib/store/product-colors": productColors,
    "@/components/store/ProductPrice": { default: ({ product, variant }) => React.createElement("span", null, variant?.price ?? product.price), StoreSaleNotice: () => null },
    react: hooks,
    "react/jsx-runtime": jsxRuntime,
    "@/components/store/bag-store": { useBag: () => ({ add(payload) { calls.push(payload); return add(payload); } }) },
  }).default;
  const render = () => { cursor = 0; return Component({ product: item, ...props }); };
  const find = (predicate) => elements(render()).find(predicate);
  const select = (name) => {
    const label = find((node) => node.type === "label" && content(node).startsWith(`${name} for ${item.name}`));
    assert.ok(label, `Missing accessible ${name} selection`);
    return elements(label).find((node) => node.type === "select");
  };
  return {
    calls, tracked, render, find, select,
    choose(name, value) { select(name).props.onChange({ currentTarget: { value } }); },
    button: () => find((node) => node.type === "button"),
    announcement: () => content(find((node) => node.props["aria-live"] === "polite")),
  };
}

test("walk quick buy requires the shopper to choose both color and size before adding", () => {
  const view = fixture();
  assert.equal(view.select("Color").props.value, "");
  assert.equal(view.select("Size").props.value, "");
  assert.equal(view.button().props.disabled, true);
  view.button().props.onClick();
  view.choose("Color", "Blue");
  assert.equal(view.button().props.disabled, true);
  view.button().props.onClick();
  assert.equal(view.calls.length, 0, "An incomplete choice must remain guarded even if a handler is called directly");
  view.choose("Size", "M");
  assert.equal(view.button().props.disabled, false);
});

test("walk quick buy sends the exact chosen variant and announces the product, color, and size", () => {
  const view = fixture();
  view.choose("Color", "Blue");
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.deepEqual(view.calls, [{
    productId: "script-hoodie",
    productName: "Script Hoodie",
    productCode: "RU—009",
    variantId: "gid://shopify/ProductVariant/105",
    variantTitle: "Blue / M",
    selectedOptions: [{ name: "Color", value: "Blue" }, { name: "Size", value: "M" }],
    unitPrice: "$68",
    priceAmount: "68.00",
    currencyCode: "USD",
    image: product.variants[4].image,
    expectedShipDate: "2026-10-01",
  }]);
  assert.equal(content(view.button()), "Added ✓");
  assert.equal(view.announcement(), "Script Hoodie, Blue, M added to bag.");
});

test("changing color clears size and previous success feedback before another purchase", () => {
  const view = fixture({ ...product, expectedShipDate: undefined });
  view.choose("Color", "Black");
  view.choose("Size", "S");
  view.button().props.onClick();
  view.choose("Color", "Blue");
  assert.equal(view.select("Size").props.value, "");
  assert.equal(view.button().props.disabled, true);
  assert.equal(content(view.button()), "Add to bag");
  assert.equal(view.announcement(), "");
  view.button().props.onClick();
  assert.equal(view.calls.length, 1);
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.deepEqual(view.calls.map((item) => item.variantId), ["gid://shopify/ProductVariant/101", "gid://shopify/ProductVariant/105"]);
});

test("a selected variant's higher price is disclosed before adding and clears when its selection changes", () => {
  const view = fixture();
  const disclosedPrice = () => view.find((node) => node.type === "p" && node.props["aria-live"] === "polite");
  assert.equal(disclosedPrice(), undefined);
  view.choose("Color", "Black");
  view.choose("Size", "S");
  assert.equal(disclosedPrice(), undefined, "The matching card price need not be repeated");
  view.choose("Color", "Blue");
  view.choose("Size", "M");
  assert.match(renderToStaticMarkup(disclosedPrice()), />\$68</);
  assert.equal(view.calls.length, 0, "The price must be visible before purchase");
  view.choose("Color", "Black");
  assert.equal(disclosedPrice(), undefined, "An incomplete choice must not retain the previous variant's price");
});

test("unavailable colors and unavailable or missing size combinations cannot be purchased", () => {
  const view = fixture();
  const option = (name, value) => elements(view.select(name)).find((node) => node.type === "option" && node.props.value === value);
  assert.equal(option("Color", "Grey").props.disabled, true);
  assert.equal(option("Color", "Blue").props.disabled, false);
  view.choose("Color", "Black");
  assert.equal(option("Size", "S").props.disabled, false);
  assert.equal(option("Size", "M").props.disabled, true);
  view.choose("Size", "M");
  assert.equal(view.button().props.disabled, true);
  view.button().props.onClick();
  view.choose("Color", "Blue");
  assert.equal(option("Size", "S").props.disabled, true);
  assert.equal(option("Size", "M").props.disabled, false);
  assert.equal(option("Size", "L").props.disabled, true, "A combination absent from Shopify is unavailable");
  view.choose("Size", "L");
  view.button().props.onClick();
  assert.equal(view.calls.length, 0);
});

test("a fixed color is carried into the purchased variant without a redundant color control", () => {
  const item = {
    ...product,
    options: [{ name: "Color", values: ["White"] }, { name: "Size", values: ["S", "M"] }],
    variants: [variant(201, "White", "S"), variant(202, "White", "M")],
  };
  const view = fixture(item);
  assert.equal(elements(view.render()).filter((node) => node.type === "select").length, 1);
  assert.equal(view.button().props.disabled, true);
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.equal(view.calls[0].variantId, "gid://shopify/ProductVariant/202");
  assert.deepEqual(view.calls[0].selectedOptions, [{ name: "Color", value: "White" }, { name: "Size", value: "M" }]);
});

test("the featured Grey hoodie needs only a size and adds the exact Grey variant and photo", () => {
  const greyMedium = variant(107, "Grey", "M");
  const item = { ...product, variants: [...product.variants, greyMedium] };
  const before = structuredClone(item);
  const view = fixture(item, () => 1, { color: "Grey" });
  assert.equal(elements(view.render()).filter((node) => node.type === "select").length, 1);
  assert.equal(view.select("Size").props.value, "");
  assert.equal(view.button().props.disabled, true);
  view.button().props.onClick();
  assert.equal(view.calls.length, 0);
  const small = elements(view.select("Size")).find((node) => node.type === "option" && node.props.value === "S");
  assert.equal(small.props.disabled, true, "Grey availability must not inherit available Black sizes");
  view.choose("Size", "M");
  assert.equal(view.button().props.disabled, false);
  view.button().props.onClick();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].productId, item.id);
  assert.equal(view.calls[0].variantId, greyMedium.id);
  assert.deepEqual(view.calls[0].selectedOptions, greyMedium.selectedOptions);
  assert.deepEqual(view.calls[0].image, greyMedium.image);
  assert.equal(view.announcement(), "Script Hoodie, Grey, M added to bag.");
  assert.deepEqual(item, before, "Quick buy must preserve the canonical catalog product");
});

test("the featured Grey hoodie stays sold out even when Black can still be purchased", () => {
  const view = fixture(product, () => 1, { color: "Grey" });
  assert.ok(product.variants.some((item) => item.available && item.title.startsWith("Black")));
  assert.equal(elements(view.render()).filter((node) => node.type === "select").length, 1);
  assert.equal(view.select("Size").props.disabled, true);
  assert.equal(content(view.button()), "Sold out");
  assert.equal(view.button().props.disabled, true);
  view.choose("Size", "S");
  view.button().props.onClick();
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.deepEqual(view.calls, []);
});

test("a single default variant needs no dropdown and does not announce Default Title", () => {
  const item = {
    ...product,
    options: [{ name: "Title", values: ["Default Title"] }],
    variants: [{ ...variant(301, "Black", "S"), title: "Default Title", selectedOptions: [{ name: "Title", value: "Default Title" }] }],
  };
  const view = fixture(item);
  assert.equal(elements(view.render()).filter((node) => node.type === "select").length, 0);
  assert.equal(view.button().props.disabled, false);
  view.button().props.onClick();
  assert.equal(view.calls[0].variantId, "gid://shopify/ProductVariant/301");
  assert.equal(view.announcement(), "Script Hoodie added to bag.");
});

test("fully sold-out and variantless products stay disabled even when handlers are invoked", () => {
  for (const variants of [product.variants.map((item) => ({ ...item, available: false })), []]) {
    const view = fixture({ ...product, available: true, variants });
    assert.equal(content(view.button()), "Sold out");
    assert.equal(view.button().props.disabled, true);
    assert.ok(elements(view.render()).filter((node) => node.type === "select").every((node) => node.props.disabled));
    view.choose("Color", "Black");
    view.choose("Size", "S");
    view.button().props.onClick();
    assert.equal(view.calls.length, 0);
    assert.equal(view.announcement(), "");
  }
});

test("a bag failure keeps the selection, reports failure, and confirms only a successful retry", () => {
  let fail = true;
  const view = fixture(product, () => { if (fail) throw new Error("Bag unavailable"); return 1; });
  view.choose("Color", "Blue");
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.equal(content(view.button()), "Preorder");
  assert.equal(view.announcement(), "");
  assert.match(content(view.find((node) => node.props.role === "alert")), /Couldn’t save to bag/);
  assert.equal(view.select("Color").props.value, "Blue");
  assert.equal(view.select("Size").props.value, "M");
  fail = false;
  view.button().props.onClick();
  assert.equal(view.calls.length, 2);
  assert.equal(view.find((node) => node.props.role === "alert"), undefined);
  assert.equal(content(view.button()), "Added ✓");
});

test("real bag persistence failures never announce success or dispatch a bag-change event", () => {
  let denyStorage = true;
  const writes = [];
  const events = [];
  const bag = load("src/components/store/bag-store.ts", { react: React }, {
    window: {
      localStorage: {
        getItem: () => null,
        setItem(key, value) {
          if (denyStorage) throw new DOMException("Storage denied", "SecurityError");
          writes.push({ key, value: JSON.parse(value) });
        },
      },
      dispatchEvent(event) { events.push(event.type); },
    },
  });
  const view = fixture(product, bag.addBagItem);
  view.choose("Color", "Blue");
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.equal(view.announcement(), "");
  assert.ok(view.find((node) => node.props.role === "alert"));
  assert.deepEqual(writes, []);
  assert.deepEqual(events, []);
  denyStorage = false;
  view.button().props.onClick();
  assert.equal(writes[0].key, "ruined:bag:v1");
  assert.equal(writes[0].value[0].variantId, "gid://shopify/ProductVariant/105");
  assert.equal(writes[0].value[0].quantity, 1);
  assert.deepEqual(events, ["ruined:bag-change"]);
  assert.equal(view.announcement(), "Script Hoodie, Blue, M added to bag.");
});

test("quick-buy gestures stay local without canceling native controls or capturing keyboard and pointer release", () => {
  const view = fixture();
  const panel = view.render();
  assert.equal(panel.props["data-journey-quick-buy"], product.id);
  for (const handler of ["onPointerDown", "onWheel", "onClick"]) {
    let stopped = 0;
    let prevented = 0;
    panel.props[handler]({ stopPropagation() { stopped++; }, preventDefault() { prevented++; } });
    assert.equal(stopped, 1, `${handler} must not reach the mobile walk stage`);
    assert.equal(prevented, 0, `${handler} must preserve the browser's native control action`);
  }
  for (const node of elements(panel)) {
    for (const handler of ["onKeyDown", "onKeyUp", "onPointerUp", "onPointerCancel", "onPointerMove"]) {
      assert.equal(node.props[handler], undefined, `${handler} must remain with the native control or enclosing stage`);
    }
  }
});

const sizes = ["XS", "S", "M", "L", "XL", "2XL"];
const dawson = {
  id: "dawson-jacket", name: "Dawson Jacket", shopifyProductGid: "gid://shopify/Product/15596325962049",
  price: "$199", code: "RU—001", expectedShipDate: "2027-04-30",
  image: { url: "/dawson.webp", alt: "Dawson Jacket" },
  options: [{ name: "Size", values: sizes }],
  variants: sizes.map((size, i) => ({
    ...variant(401 + i, "", size, size !== "XS", "199.00"), title: size,
    selectedOptions: [{ name: "Size", value: size }], image: undefined,
  })),
};

function renderWalkStore(products) {
  const common = {
    "@/lib/store/product-colors": productColors,
    "@/components/store/ProductPrice": { default: ({ product, variant }) => React.createElement("span", null, variant?.price ?? product.price), StoreSaleNotice: () => null },
    react: React,
    "react/jsx-runtime": jsxRuntime,
  };
  const QuickBuy = load("src/components/sequence/JourneyQuickBuy.tsx", {
    ...common, "@/components/store/bag-store": { useBag: () => ({ add: () => assert.fail("Rendering cannot add to the bag") }) },
  }).default;
  const { JourneyStoreIndex } = load("src/components/sequence/JourneyIndexes.tsx", {
    ...common,
    "next/link": { default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/image": { default: ({ src, alt }) => React.createElement("img", { src, alt }) },
    "@/data/navigation": { EXPLORE_ROOMS: [] },
    "@/lib/store/catalog": load("src/lib/store/catalog.ts", {}),
    "./JourneyQuickBuy": { default: QuickBuy },
  });
  return parseFragment(renderToStaticMarkup(React.createElement(JourneyStoreIndex, { products, catalogStatus: "ready" })));
}

const nodes = (node) => [node, ...(node.childNodes ?? []).flatMap(nodes)];
const attr = (node, name) => node.attrs?.find((attribute) => attribute.name === name)?.value;

test("the walk offers one size selector for the published Dawson and keeps both links separate from purchase controls", () => {
  const items = [product, dawson, { ...product, id: "womens-crop-tee" }];
  const before = structuredClone(items);
  const all = nodes(renderWalkStore(items));
  assert.deepEqual(all.map((node) => attr(node, "data-journey-quick-buy")).filter(Boolean), [dawson.id]);
  const links = all.filter((node) => node.tagName === "a");
  assert.deepEqual(links.map((link) => attr(link, "href")).sort(), ["/store", "/store/dawson-jacket"]);
  for (const link of links) assert.ok(!nodes(link).some((node) => ["select", "button"].includes(node.tagName)));
  assert.equal(all.filter((node) => node.tagName === "select").length, 1);
  const options = all.filter((node) => node.tagName === "option" && attr(node, "value"));
  assert.deepEqual(options.map((node) => attr(node, "value")), sizes);
  assert.deepEqual(options.filter((node) => attr(node, "disabled") !== undefined).map((node) => attr(node, "value")), ["XS"]);
  const buttons = all.filter((node) => node.tagName === "button");
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].childNodes[0].value, "Preorder");
  assert.ok(attr(buttons[0], "disabled") !== undefined, "Choose a size before adding a preorder");
  assert.deepEqual(items, before);
});

test("the Dawson preview and sold-out state cannot accept a new order", () => {
  const soldOut = { ...dawson, variants: dawson.variants.map((item) => ({ ...item, available: false })) };
  const controls = (products) => nodes(renderWalkStore(products)).filter((node) => ["select", "button"].includes(node.tagName));
  assert.deepEqual(controls([product]), []);
  assert.ok(controls([product, soldOut]).every((node) => attr(node, "disabled") !== undefined));
});

test("a Dawson preorder carries the chosen size, price, image and expected ship date to the bag", () => {
  const view = fixture(dawson);
  view.choose("Size", "XS");
  view.button().props.onClick();
  assert.deepEqual(view.calls, []);
  view.choose("Size", "2XL");
  view.button().props.onClick();
  assert.equal(view.calls.length, 1);
  const [line] = view.calls;
  assert.equal(line.productId, dawson.id);
  assert.equal(line.variantId, "gid://shopify/ProductVariant/406");
  assert.deepEqual(line.selectedOptions, [{ name: "Size", value: "2XL" }]);
  assert.equal(line.unitPrice, "$199");
  assert.equal(line.priceAmount, "199.00");
  assert.equal(line.expectedShipDate, "2027-04-30");
  assert.deepEqual(line.image, dawson.image);
  assert.equal(view.announcement(), "Dawson Jacket, 2XL added to bag.");
});

test("quick buy reports the exact added variant once and never reports a failed bag write", () => {
  const view = fixture();
  view.choose("Color", "Blue");
  view.choose("Size", "M");
  view.button().props.onClick();
  assert.equal(view.tracked.length, 1);
  assert.equal(view.tracked[0].item, product);
  assert.equal(view.tracked[0].selected.id, "gid://shopify/ProductVariant/105");
  const broken = fixture(product, () => { throw new Error("Storage unavailable"); });
  broken.choose("Color", "Blue");
  broken.choose("Size", "M");
  broken.button().props.onClick();
  assert.equal(broken.tracked.length, 0);
});
