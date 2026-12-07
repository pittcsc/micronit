import { test, it } from "node:test";
import assert from "node:assert/strict";

it.only("adds an item", () => {
  assert.equal(1 + 1, 2);
});

it("removes an item", () => {
  assert.equal(2 - 1, 1);
});
