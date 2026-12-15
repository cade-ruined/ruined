import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { applyStorePromotion } from "../public/linkinbio/promotion.js";
import { STORE_SALE_START, STORE_SALE_END } from "../public/store-promotion-config.js";

test("Link in Bio leads with one Dawson preorder and keeps the store and directory links", () => {
  const html = readFileSync(new URL("../public/linkinbio/index.html", import.meta.url), "utf8");
  const main = html.split("<main>")[1].split("</main>")[0];
  const links = Array.from(main.matchAll(/<a\b[^>]*href="([^"]+)"/g), match => match[1]);
  assert.deepEqual(links.filter(href => href.startsWith("https://theruinedproject.com/store")), [
    "https://theruinedproject.com/store/dawson-jacket",
    "https://theruinedproject.com/store",
  ]);
  assert.equal(links[0], "https://theruinedproject.com/store/dawson-jacket");
  assert.ok(links.includes("https://members.theruinedproject.com/membership"));
  assert.ok(links.includes("https://theruinedproject.com/community"));
  assert.ok(links.includes("https://theruinedproject.com/"));
  assert.ok(links.includes("https://www.instagram.com/theruinedproject/"));
  const feature = main.split("</a>")[0];
  assert.match(feature, /full-front\.webp[\s\S]+full-back\.webp/);
  assert.match(feature, /data-regular-cents="19900"[\s\S]+data-current-price>\$199</);
  assert.match(feature, /April 2027[\s\S]+Preorder/);
});

test("link-in-bio prices and notice follow the shared sale window and revert on expiry", () => {
  const notice = { textContent: "", hidden: true };
  const prices = [9600, 6800, 6400].map((cents) => {
    const current = { textContent: "" };
    const regular = { textContent: "", hidden: true };
    return {
      dataset: { regularCents: String(cents) }, current, regular,
      querySelector: (selector) => selector === "[data-current-price]" ? current : regular,
    };
  });
  const doc = { querySelectorAll: (selector) => selector === "[data-store-sale]" ? [notice] : prices };
  applyStorePromotion(doc, Date.parse(STORE_SALE_START) - 1);
  assert.equal(notice.hidden, true);
  assert.deepEqual(prices.map((price) => price.current.textContent), ["$96", "$68", "$64"]);
  applyStorePromotion(doc, Date.parse(STORE_SALE_START));
  assert.equal(notice.hidden, false);
  assert.deepEqual(prices.map((price) => price.current.textContent), ["$67.20", "$47.60", "$44.80"]);
  assert.ok(prices.every((price) => !price.regular.hidden));
  applyStorePromotion(doc, Date.parse(STORE_SALE_END));
  assert.equal(notice.hidden, true);
  assert.deepEqual(prices.map((price) => price.current.textContent), ["$96", "$68", "$64"]);
  assert.ok(prices.every((price) => price.regular.hidden));
});
