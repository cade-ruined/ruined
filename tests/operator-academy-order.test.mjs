import assert from "node:assert/strict";
import test from "node:test";
import { sortOpsAcademyResources } from "../src/lib/platform/ops-academy-model.ts";

const collections = [{ collectionId: "foundations", name: "Foundations", position: 1 }, { collectionId: "later", name: "The Work", position: 2 }];
const resource = (id, position, collectionId = "foundations", title = `Foundations ${id}`) => ({ resourceId: id, position, collectionId, title });

test("Academy preserves saved lesson sequence despite most-recently-edited input order", () => {
  const editedOrder = [resource("03", 3), resource("01", 1), resource("04", 4), resource("02", 2)];
  assert.deepEqual(sortOpsAcademyResources(editedOrder, collections).map(row => row.resourceId), ["01", "02", "03", "04"]);
  assert.deepEqual(editedOrder.map(row => row.resourceId), ["03", "01", "04", "02"], "sorting never mutates the snapshot input");
});

test("Academy honors collection sequence, pending draft positions and numeric title ties", () => {
  const rows = [resource("later", 1, "later", "Another lesson"), resource("10", 2), resource("2", 2), resource("draft", 1, "foundations", "Draft moved to first"), resource("uncollected", 1, null)];
  assert.deepEqual(sortOpsAcademyResources(rows, collections).map(row => row.resourceId), ["draft", "2", "10", "later", "uncollected"]);
});
